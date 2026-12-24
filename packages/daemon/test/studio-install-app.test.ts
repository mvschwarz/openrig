// Add an app: Core runs the Studio's own SDK installer with the Studio folder named, then answers the runtime's report on the
// registration marker the installer wrote. These tests stand in a fake installer for the real one and write the files it would.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installStudioApp, studioInstallerPath, StudioAppRefused, type RunInstaller } from "../src/domain/studio-install-app.js";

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

  it("an active report that lists this app as missing is a failed start: the app isn't running", async () => {
    const workspace = studio(), source = appFolder({ id: "releases", name: "Releases" });
    const run: RunInstaller = async () => {
      writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-3" });
      writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-3", state: "active", missing: ["releases"] });
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(await installStudioApp({ workspace, source, run, sleep: noSleep })).toEqual(
      { id: "releases", name: "Releases", state: "failed", error: "the Studio couldn't find this app's files", missing: ["releases"], output: "" });
  });

  it("an enable that fails after the copy names --replace, not the installer's own flags", async () => {
    const workspace = studio(), source = appFolder({ id: "releases" });
    const run: RunInstaller = async () => ({ code: 1, stdout: "", stderr: "\nThe app was installed but could not be enabled. Resolve the settings error, then retry the same command with --force --enable.\n" });
    const error = await installStudioApp({ workspace, source, run, sleep: noSleep }).catch(e => e);
    expect(error.message).toBe("The app was installed but could not be enabled. Resolve the settings error, then add it again with --replace.");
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
