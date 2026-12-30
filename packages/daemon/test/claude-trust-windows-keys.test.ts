// Check the state OpenRig writes against the forward-slash keys observed in Claude's .claude.json.
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function bootstrap(cwd: string, home: string, writes: string[] = []) {
  const fsOps: ClaudeAdapterFsOps = {
    homedir: home, exists: fs.existsSync, mkdirp: p => { fs.mkdirSync(p, { recursive: true }); },
    readFile: p => fs.readFileSync(p, "utf8"), writeFile: (p, text) => { writes.push(p); fs.writeFileSync(p, text); },
    copyFile: (src, dest) => { fs.copyFileSync(src, dest); }, readdir: p => fs.readdirSync(p),
  };
  new ClaudeCodeAdapter({ tmux: {} as TmuxAdapter, fsOps, sleep: async () => {} }).ensureManagedBootstrap({ cwd });
  return JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
    projects: Record<string, unknown>; hasCompletedOnboarding: boolean;
  };
}

function tempRoot() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-trust-win-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, home };
}

const forward = (folder: string) => folder.replaceAll("\\", "/");
const lower = (folder: string) => folder[0]!.toLowerCase() + folder.slice(1);
const upper = (folder: string) => folder[0]!.toUpperCase() + folder.slice(1);

describe.runIf(process.platform === "win32")("Claude pre-launch trust on native Windows", () => {
  it("trusts a plain folder under its forward-slash key", () => {
    const { root, home } = tempRoot();
    const seat = path.join(root, "seat");
    fs.mkdirSync(seat);
    const { projects } = bootstrap(seat, home);
    expect(forward(seat)).toMatch(/^[A-Za-z]:\//);
    expect(projects[forward(seat)]).toEqual({ hasTrustDialogAccepted: true });
  });

  it("trusts the git root a seat below it needs under the forward-slash key too", () => {
    const { root, home } = tempRoot();
    const repo = path.join(root, "repo");
    const seat = path.join(repo, "rig", "seat");
    fs.mkdirSync(seat, { recursive: true });
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
    const { projects } = bootstrap(seat, home);
    expect(projects[forward(repo)]).toEqual({ hasTrustDialogAccepted: true });
    expect(projects[forward(seat)]).toEqual({ hasTrustDialogAccepted: true });
  });

  it("trusts both drive-letter spellings of the seat and its git root", () => {
    const { root, home } = tempRoot();
    const repo = path.join(root, "repo");
    const seat = path.join(repo, "seat");
    fs.mkdirSync(seat, { recursive: true });
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
    const { projects } = bootstrap(lower(seat), home);
    for (const folder of [seat, repo]) {
      expect(projects[forward(lower(folder))]).toEqual({ hasTrustDialogAccepted: true });
      expect(projects[forward(upper(folder))]).toEqual({ hasTrustDialogAccepted: true });
    }
  });

  it("preserves a malformed slash key while provisioning trust and onboarding", () => {
    const { root, home } = tempRoot();
    const seat = path.join(root, "seat");
    fs.mkdirSync(seat);
    const bad = forward(lower(seat));
    const good = forward(upper(seat));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      projects: { [bad]: null, [good]: { kept: 1 } },
    }));

    expect(bootstrap(seat, home)).toMatchObject({
      hasCompletedOnboarding: true,
      projects: {
        [bad]: null,
        [good]: { kept: 1, hasTrustDialogAccepted: true },
        [seat]: { hasTrustDialogAccepted: true },
      },
    });
  });

  it("adds the other slash key when the matching key is malformed", () => {
    const { root, home } = tempRoot();
    const seat = path.join(root, "seat");
    fs.mkdirSync(seat);
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      hasCompletedOnboarding: true,
      projects: { [seat]: { hasTrustDialogAccepted: true }, [forward(seat)]: [] },
    }));
    const { projects } = bootstrap(seat, home);
    expect(projects[forward(seat)]).toEqual([]);
    expect(projects[forward(lower(seat))]).toEqual({ hasTrustDialogAccepted: true });
  });

  it("leaves a trusted junction target on another drive untouched", () => {
    const { root, home } = tempRoot();
    const seat = root[0] === "D" ? "C:\\seat" : "D:\\seat";
    const realpath = vi.spyOn(fs.realpathSync, "native").mockReturnValue(root);
    cleanup.push(() => realpath.mockRestore());
    const trusted = { hasTrustDialogAccepted: true };
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: {
      [seat]: trusted, [forward(seat)]: trusted, [root]: trusted, [forward(root)]: trusted,
    } }));
    const writes: string[] = [];
    bootstrap(seat, home, writes);
    expect(writes).toEqual([]);
  });

  it("leaves trusted lowercase slash keys untouched when realpath and git return uppercase", () => {
    const { root, home } = tempRoot();
    const seat = path.join(root, "seat");
    fs.mkdirSync(seat);
    execFileSync("git", ["init", "-q", root], { stdio: "ignore" });
    const trusted = { hasTrustDialogAccepted: true };
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: {
      [lower(seat)]: trusted, [seat]: trusted, [forward(lower(seat))]: trusted,
      [root]: trusted, [forward(lower(root))]: trusted,
    } }));
    const writes: string[] = [];
    bootstrap(lower(seat), home, writes);
    expect(writes).toEqual([]);
  });

  it("writes the missing git root spelling only when the launch drive changes case", () => {
    const { root, home } = tempRoot();
    const repo = path.join(root, "repo");
    const seat = path.join(repo, "seat");
    fs.mkdirSync(seat, { recursive: true });
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
    const trusted = { hasTrustDialogAccepted: true };
    const before = JSON.stringify({ hasCompletedOnboarding: true, projects: {
      [seat]: trusted, [lower(seat)]: trusted, [forward(seat)]: trusted, [forward(lower(seat))]: trusted,
      [repo]: trusted, [forward(repo)]: trusted,
    } });
    const file = path.join(home, ".claude.json");
    fs.writeFileSync(file, before);
    const writes: string[] = [];
    bootstrap(seat, home, writes);
    expect(writes).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);

    expect(bootstrap(lower(seat), home).projects[forward(lower(repo))]).toEqual(trusted);
  });
});
