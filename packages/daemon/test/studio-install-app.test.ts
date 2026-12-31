// Add an app: Core runs the Studio's own SDK installer with the Studio folder named, then answers the runtime's report on the
// registration marker the installer wrote. These tests stand in a fake installer for the real one and write the files it would.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installStudioApp, installerOutcome, studioInstallerPath, StudioAppRefused, StudioAppStopped, StudioAppPartial, type RunInstaller } from "../src/domain/studio-install-app.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function studio(): string {
  const workspace = temp("openrig-studio-install-");
  const installer = studioInstallerPath(workspace);
  fs.mkdirSync(path.dirname(installer), { recursive: true });
  fs.writeFileSync(installer, "// the shipped SDK installer stands here\n");
  return workspace;
}

function appFolder(manifest: unknown): string {
  const dir = temp("openrig-app-");
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, "app.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return dir;
}

const writeJson = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
const noSleep = async () => {};

describe("installStudioApp", () => {
  it("runs the Studio's own installer with the Studio folder named, and answers active from the runtime's report on its marker", async () => {
    const workspace = studio(), source = appFolder({ id: "releases", name: "Releases" }), provider = appFolder({ id: "releases-provider" });
    const calls: Array<{ installer: string; args: string[]; dir: string | undefined }> = [];
    const run: RunInstaller = async (installer, args, env) => {
      calls.push({ installer, args, dir: env.OPENRIG_STUDIO_DIR });
      writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-2" });
      writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-2", state: "active", generation: 2 });
      return { code: 0, stdout: "installed releases\n", stderr: "" };
    };
    const result = await installStudioApp({ workspace, source, provider, run, sleep: noSleep });
    expect(calls).toEqual([{ installer: studioInstallerPath(workspace), args: [source, "--enable", "--provider", provider], dir: workspace }]);
    expect(result).toEqual({ id: "releases", name: "Releases", state: "active", output: "installed releases" });
  });

  it("waits for the report on the new marker, not an older one, and carries a failure's reason", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-1", state: "active" });
    const run: RunInstaller = async () => { writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-2" }); return { code: 0, stdout: "", stderr: "" }; };
    let polls = 0;
    const sleep = async () => {
      if (++polls === 3) writeJson(path.join(workspace, ".runtime", "extensions-status.json"),
        { marker: "m-2", state: "failed", error: "provider import failed", missing: ["ffmpeg"] });
    };
    const result = await installStudioApp({ workspace, source, run, sleep });
    expect(polls).toBe(3);
    expect(result).toEqual({ id: "releases", name: "releases", state: "failed", error: "provider import failed", missing: ["ffmpeg"], output: "" });
  });

  it("answers pending when the runtime hasn't reported within the wait", async () => {
    const workspace = studio(), source = appFolder({ id: "releases", name: "Releases" });
    const run: RunInstaller = async () => { writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-9" }); return { code: 0, stdout: "", stderr: "" }; };
    let polls = 0;
    const result = await installStudioApp({ workspace, source, run, waitMs: 1000, pollMs: 250, sleep: async () => { polls++; } });
    expect(result.state).toBe("pending");
    expect(polls).toBe(5);
  });

  it("passes the installer's refusal on verbatim", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const run: RunInstaller = async () => ({ code: 2, stdout: "checking releases\n", stderr: "app.json: entry \"dist/app.js\" does not exist\n" });
    const error = await installStudioApp({ workspace, source, run, sleep: noSleep }).catch(e => e);
    expect(error).toBeInstanceOf(StudioAppRefused);
    expect(error.name).toBe("StudioAppRefused");
    expect(error.message).toBe("app.json: entry \"dist/app.js\" does not exist");
    expect(error.output).toBe("checking releases\napp.json: entry \"dist/app.js\" does not exist");
  });

  it("replace: asks the installer to replace the app, and its 'already installed' refusal names --replace, not its own flag", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const seen: string[][] = [];
    const refuse: RunInstaller = async (_i, args) => { seen.push(args); return { code: 1, stdout: "", stderr: `\nreleases is already installed at ${workspace}/extensions/apps/releases. Use --force to replace it.\n` }; };
    const error = await installStudioApp({ workspace, source, run: refuse, sleep: noSleep }).catch(e => e);
    expect(error.message).toBe(`releases is already installed at ${workspace}/extensions/apps/releases. Add it again with --replace to replace it.`);
    await installStudioApp({ workspace, source, replace: true, run: refuse, sleep: noSleep }).catch(() => {});
    expect(seen).toEqual([[source, "--enable"], [source, "--enable", "--force"]]);
  });

  // The SDK's words when the app is one Studio already ships: they name --keep-local, an option this command doesn't have.
  const shippedRefusal = "\ninstall failed, previous state restored: An extension replaces a shipped app/provider of the same name. Use --keep-local to keep the workspace's version; the shipped one stays in the current generation.\n";

  // Red before: the refusal said to add the id to studio.json by hand and restart the daemon, and never named rig ui enable-app.
  it("an app that ships with Studio: the refusal names rig ui enable-app with its id, never an option the command doesn't have", async () => {
    const workspace = studio();
    for (const platform of ["darwin", "linux"] as const) {
      for (const [id, name] of [["files", "Files"], ["observatory", "Observatory"], ["herdr", "Herdr"]]) {
        const source = appFolder({ id, name });
        const run: RunInstaller = async () => ({ code: 1, stdout: "", stderr: shippedRefusal });
        const error = await installStudioApp({ workspace, source, run, sleep: noSleep, platform }).catch(e => e);
        expect(error).toBeInstanceOf(StudioAppRefused);
        expect(error.message).toBe(`${name} ships with Studio: turn it on with rig ui enable-app ${id}.`);
        expect(error.message).not.toMatch(/--keep-local|--replace|--force|unknown option|studio\.json/);
      }
    }
  });

  it("an app that ships with Studio, with --replace: the same advice, since replacing gives the same refusal", async () => {
    const workspace = studio(), source = appFolder({ id: "observatory", name: "Observatory" });
    const seen: string[][] = [];
    const run: RunInstaller = async (_i, args) => { seen.push(args); return { code: 1, stdout: "", stderr: shippedRefusal }; };
    const error = await installStudioApp({ workspace, source, replace: true, run, sleep: noSleep, platform: "linux" }).catch(e => e);
    expect(seen).toEqual([[source, "--enable", "--force"]]);
    expect(error).toBeInstanceOf(StudioAppRefused);
    expect(error.message).toBe("Observatory ships with Studio: turn it on with rig ui enable-app observatory.");
    expect(error.message).not.toMatch(/--keep-local|--replace|--force|unknown option/);
  });

  // On Windows, rig ui enable-app refuses (it can't restart Studio safely there: studio-enable-app.ts restartRefusal), so the
  // refusal keeps the way that works there: the id in studio.json, then a daemon restart.
  it("an app that ships with Studio, on Windows: the refusal says how to turn it on in studio.json, since enable-app can't there", async () => {
    const workspace = studio(), source = appFolder({ id: "observatory", name: "Observatory" });
    const run: RunInstaller = async () => ({ code: 1, stdout: "", stderr: shippedRefusal });
    const error = await installStudioApp({ workspace, source, run, sleep: noSleep, platform: "win32" }).catch(e => e);
    expect(error).toBeInstanceOf(StudioAppRefused);
    expect(error.message).toBe(`Observatory ships with Studio: add its id, "observatory", to "apps" and "profileKeep" in ${path.join(workspace, "studio.json")} and restart the daemon (rig daemon stop, then rig daemon start).`);
    expect(error.message).not.toMatch(/enable-app|--keep-local|--replace|--force|unknown option/);
  });

  it("an app that doesn't ship with Studio keeps the installer's other refusals as they were", async () => {
    const workspace = studio(), source = appFolder({ id: "releases", name: "Releases" });
    const staged = "install failed, previous state restored: A release is staged. Activate it or roll it back before relinking extensions.";
    const run: RunInstaller = async () => ({ code: 1, stdout: "", stderr: `\n${staged}\n` });
    for (const replace of [false, true]) {
      const error = await installStudioApp({ workspace, source, replace, run, sleep: noSleep }).catch(e => e);
      expect(error).toBeInstanceOf(StudioAppRefused);
      expect(error.message).toBe(staged);
    }
  });

  it("an active report whose missing list left this app out is a failed start, with the runtime's own words; a provider conflict isn't", async () => {
    const workspace = studio(), source = appFolder({ id: "releases", name: "Releases" });
    const report = (missing: string[]) => async () => {
      writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-3" });
      writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-3", state: "active", missing });
      return { code: 0, stdout: "", stderr: "" };
    };
    const surface = "releases: surface entry missing (surfaces/releases.html)";
    expect(await installStudioApp({ workspace, source, run: report(["files: no app.json at /x", surface]), sleep: noSleep })).toEqual(
      { id: "releases", name: "Releases", state: "failed", error: surface, missing: ["files: no app.json at /x", surface], output: "" });
    const noManifest = `releases: no app.json at ${workspace}/extensions/apps/releases`;
    expect((await installStudioApp({ workspace, source, run: report([noManifest]), sleep: noSleep })).error).toBe(noManifest);
    // A provider conflict names the app too, but it's composed and runs: still active.
    const conflict = "releases: declares ffmpeg entry dist/a.js but files declared dist/b.js";
    expect((await installStudioApp({ workspace, source, run: report([conflict]), sleep: noSleep })).state).toBe("active");
    // Another app's entry never fails this one.
    expect((await installStudioApp({ workspace, source, run: report(["releases-old: surface entry missing (x)"]), sleep: noSleep })).state).toBe("active");
  });

  it("an enable that fails after the copy is a partial add, never a refusal, and names --replace, not the installer's own flags", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const run: RunInstaller = async () => ({ code: 1, stdout: "", stderr: "\nThe app was installed but could not be enabled. Resolve the settings error, then retry the same command with --force --enable.\n" });
    const error = await installStudioApp({ workspace, source, run, sleep: noSleep }).catch(e => e);
    // The files are in the Studio, so "refused" (nothing added) would be wrong.
    expect(error).toBeInstanceOf(StudioAppPartial);
    expect(error).not.toBeInstanceOf(StudioAppRefused);
    expect(error.message).toBe("The app was installed but could not be enabled. Resolve the settings error, then add it again with --replace.");
  });

  it("the installer's own outcome: a time-limit kill, a signal, or output past the buffer is a stop, never an exit code that reads as refused", () => {
    expect(installerOutcome(null, "ok", "")).toEqual({ code: 0, stdout: "ok", stderr: "" });
    expect(installerOutcome(Object.assign(new Error("exit"), { code: 2 }), "", "no")).toEqual({ code: 2, stdout: "", stderr: "no" });
    expect(installerOutcome(Object.assign(new Error("t"), { killed: true, signal: "SIGTERM" }), "", "").stopped).toBe("timeout");
    expect(installerOutcome(Object.assign(new Error("s"), { killed: false, signal: "SIGKILL" }), "", "").stopped).toBe("signal");
    // Output past maxBuffer kills it without `killed` or `signal`; its diagnostic stays in the output.
    const big = installerOutcome(Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "lots", "");
    expect([big.stopped, big.stdout]).toEqual(["output", "lots"]);
  });

  it("an installer stopped by too much output says so, as a stop", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const run: RunInstaller = async () => ({ code: 1, stdout: "copying\n", stderr: "", stopped: "output" });
    const e = await installStudioApp({ workspace, source, run, sleep: noSleep }).catch((x) => x);
    expect(e).toBeInstanceOf(StudioAppStopped);
    expect(e.message).toMatch(/^The installer was stopped because its output passed 4 MB before it finished, so the app may be partly added\./);
  });

  it("an installer stopped partway (its time limit, or a signal) is no refusal: the app may be partly added, and the words say what to do", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const timedOut: RunInstaller = async () => ({ code: 1, stdout: "copying\n", stderr: "", stopped: "timeout" });
    const e = await installStudioApp({ workspace, source, run: timedOut, sleep: noSleep }).catch((x) => x);
    expect(e).toBeInstanceOf(StudioAppStopped);
    expect(e).not.toBeInstanceOf(StudioAppRefused);
    expect(e.message).toBe("The installer was stopped after 120 seconds before it finished, so the app may be partly added. Check Studio's Apps, then add it again with --replace.");
    const signalled: RunInstaller = async () => ({ code: 1, stdout: "", stderr: "", stopped: "signal" });
    expect((await installStudioApp({ workspace, source, run: signalled, sleep: noSleep }).catch((x) => x)).message).toMatch(/^The installer was stopped by a signal before it finished/);
  });

  it("the daemon's bearer tokens stay out of the installer's environment", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const before = { a: process.env.OPENRIG_AUTH_BEARER_TOKEN, t: process.env.OPENRIG_TERMINAL_BEARER_TOKEN };
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "synthetic-operator"; process.env.OPENRIG_TERMINAL_BEARER_TOKEN = "synthetic-terminal";
    // Windows reads env names without case, so a lower-case copy is the same token there: it stays out too (the PR's review round).
    process.env.openrig_auth_bearer_token = "synthetic-operator-lower";
    try {
      let seen: NodeJS.ProcessEnv = {};
      const run: RunInstaller = async (_i, _a, env) => { seen = env; return { code: 2, stdout: "", stderr: "no\n" }; };
      await installStudioApp({ workspace, source, run, sleep: noSleep }).catch(() => {});
      expect(seen.OPENRIG_AUTH_BEARER_TOKEN).toBeUndefined();
      expect(seen.OPENRIG_TERMINAL_BEARER_TOKEN).toBeUndefined();
      expect(Object.keys(seen).filter((k) => /bearer_token/i.test(k))).toEqual([]);
      expect(seen.OPENRIG_STUDIO_DIR).toBe(workspace);
    } finally {
      if (before.a === undefined) delete process.env.OPENRIG_AUTH_BEARER_TOKEN; else process.env.OPENRIG_AUTH_BEARER_TOKEN = before.a;
      if (before.t === undefined) delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN; else process.env.OPENRIG_TERMINAL_BEARER_TOKEN = before.t;
      delete process.env.openrig_auth_bearer_token;
    }
  });

  it("refuses a missing folder or a folder with no app.json id before running anything", async () => {
    const workspace = studio();
    let ran = 0;
    const run: RunInstaller = async () => { ran++; return { code: 0, stdout: "", stderr: "" }; };
    for (const source of [path.join(workspace, "nowhere"), appFolder(undefined), appFolder("{not json"), appFolder({ name: "No id" })]) {
      await expect(installStudioApp({ workspace, source, run, sleep: noSleep })).rejects.toBeInstanceOf(StudioAppRefused);
    }
    expect(ran).toBe(0);
  });

  it("says so when the Studio's release has no SDK installer", async () => {
    const workspace = temp("openrig-studio-bare-"), source = appFolder({ id: "releases" });
    const error = await installStudioApp({ workspace, source, run: async () => ({ code: 0, stdout: "", stderr: "" }), sleep: noSleep }).catch(e => e);
    expect(error).not.toBeInstanceOf(StudioAppRefused);
    expect(error.message).toContain("has no SDK installer");
  });
});
