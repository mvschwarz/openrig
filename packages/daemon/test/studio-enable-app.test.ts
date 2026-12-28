// Turn on an app the Studio already ships: what it ships and whether each is on (in both studio.json's apps and profileKeep), and the
// write that turns one on (both lists, nothing else), which index.ts makes with the Studio stopped before starting it again.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { announceTurningOn, checkShippedAppPage, readStudioConfig, TURN_ON_NOTICE_MS, restartRefusal, shippedStudioApp, shippedStudioApps, StudioAppIncomplete, StudioAppNotShipped, turnOnInStudioConfig } from "../src/domain/studio-enable-app.js";
import { runtimeReport } from "../src/domain/studio-install-app.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const writeJson = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

/** A Studio whose installed release ships `apps` (folder -> app.json), with studio.json `config`. */
function studio(apps: Record<string, unknown>, config: Record<string, unknown>): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-studio-enable-"));
  dirs.push(workspace);
  for (const [dir, manifest] of Object.entries(apps)) writeJson(path.join(workspace, ".studio-release", "current", "studioApps", "apps", dir, "app.json"), manifest);
  writeJson(path.join(workspace, "studio.json"), config);
  return workspace;
}
const SHIPPED = { observatory: { id: "observatory", name: "Observatory" }, notes: { id: "notes", name: "Notes" }, files: { id: "files", name: "Files" },
  accounts: { id: "accounts", name: "Sign-ins" } };   // Studio's own Sign-ins page's app: enabled, never kept, never offered
const BASE = { appsRoot: "/release/apps", apps: ["files", "accounts"], profileKeep: ["files"], roots: { project: "/work" }, chatSeats: [] };

describe("shippedStudioApps", () => {
  it("lists what the release ships; an app is on only when studio.json has it in both apps and profileKeep", () => {
    const workspace = studio(SHIPPED, { ...BASE, apps: [...BASE.apps, "notes"] });
    expect(shippedStudioApps(workspace)).toEqual([
      { id: "files", name: "Files", on: true },
      { id: "notes", name: "Notes", on: false },   // enabled, not kept: Studio's Apps doesn't list it
      { id: "observatory", name: "Observatory", on: false },
    ]);
  });
  it("never offers Studio's own Sign-ins app (enabled for Studio's own page, never listed in Apps)", () => {
    const workspace = studio(SHIPPED, BASE);
    expect(shippedStudioApps(workspace)!.map((a) => a.id)).not.toContain("accounts");
    expect(() => shippedStudioApp(workspace, "accounts")).toThrow(StudioAppNotShipped);
  });
  it("is null for a Studio with no installed release", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-studio-bare-")); dirs.push(workspace);
    expect(shippedStudioApps(workspace)).toBeNull();
  });
});

describe("shippedStudioApp", () => {
  it("refuses an id the release doesn't ship, naming the ones it does; says so plainly with no release", () => {
    const workspace = studio(SHIPPED, BASE);
    expect(() => shippedStudioApp(workspace, "herdr")).toThrow(StudioAppNotShipped);
    expect(() => shippedStudioApp(workspace, "herdr")).toThrow("This Studio doesn't ship an app called herdr. It ships: files, notes, observatory.");
    expect(shippedStudioApp(workspace, "observatory")).toEqual({ id: "observatory", name: "Observatory", on: false });
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-studio-bare-")); dirs.push(bare);
    expect(() => shippedStudioApp(bare, "observatory")).toThrow("This Studio has no installed release, so it ships no apps to turn on.");
  });
});

describe("turnOnInStudioConfig", () => {
  it("adds the id to apps and profileKeep, each only where missing; every other key and both lists' order kept", () => {
    const workspace = studio(SHIPPED, { ...BASE, apps: [...BASE.apps, "observatory"] });
    expect(turnOnInStudioConfig(workspace, "observatory")).toBe(true);
    expect(readJson(path.join(workspace, "studio.json"))).toEqual({ ...BASE, apps: ["files", "accounts", "observatory"], profileKeep: ["files", "observatory"] });
    expect(shippedStudioApp(workspace, "observatory").on).toBe(true);
    expect(turnOnInStudioConfig(workspace, "observatory")).toBe(false);
  });
  it("keeps the file's mode and a symlinked file a link, leaving no temporary file", () => {
    const workspace = studio(SHIPPED, BASE);
    const real = path.join(workspace, "real-studio.json"); fs.renameSync(path.join(workspace, "studio.json"), real);
    fs.chmodSync(real, 0o600); fs.symlinkSync(real, path.join(workspace, "studio.json"));
    turnOnInStudioConfig(workspace, "observatory");
    expect(fs.lstatSync(path.join(workspace, "studio.json")).isSymbolicLink()).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    expect(readJson(real).profileKeep).toEqual(["files", "observatory"]);
    expect(fs.readdirSync(workspace).filter((f) => f.includes(".tmp"))).toEqual([]);
  });
  it("a settings file that isn't an object, or lists that aren't lists, is refused with nothing changed", () => {
    const workspace = studio(SHIPPED, { ...BASE, profileKeep: "files" });
    const before = fs.readFileSync(path.join(workspace, "studio.json"), "utf8");
    expect(() => turnOnInStudioConfig(workspace, "observatory")).toThrow("studio.json's profileKeep isn't a list, so nothing was changed.");
    expect(fs.readFileSync(path.join(workspace, "studio.json"), "utf8")).toBe(before);
    fs.writeFileSync(path.join(workspace, "studio.json"), "[]");
    expect(() => turnOnInStudioConfig(workspace, "observatory")).toThrow("studio.json isn't a settings object, so nothing was changed.");
    // A file that doesn't parse is named in plain words (not the parser's raw error), checked before the Studio is stopped.
    fs.writeFileSync(path.join(workspace, "studio.json"), "{ not json");
    expect(() => readStudioConfig(workspace)).toThrow("studio.json couldn't be read as settings, so nothing was changed.");
    expect(() => turnOnInStudioConfig(workspace, "observatory")).toThrow("studio.json couldn't be read as settings, so nothing was changed.");
  });
});

describe("runtimeReport after a restart", () => {
  it("takes only a report the runtime wrote since the restart began; an older one, even 'active', is pending", async () => {
    const workspace = studio(SHIPPED, BASE);
    writeJson(path.join(workspace, ".studio-release", "extensions.json"), { marker: "m-1" });
    writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-1", state: "active", at: "2026-12-27T20:00:00.000Z" });
    const noSleep = async () => {};
    expect(await runtimeReport({ workspace, id: "observatory", waitMs: 0, pollMs: 250, sleep: noSleep, since: Date.parse("2026-12-27T20:00:05Z") }))
      .toEqual({ state: "pending" });
    writeJson(path.join(workspace, ".runtime", "extensions-status.json"), { marker: "m-1", state: "active", at: "2026-12-27T20:00:09.000Z" });
    expect(await runtimeReport({ workspace, id: "observatory", waitMs: 0, pollMs: 250, sleep: noSleep, since: Date.parse("2026-12-27T20:00:05Z") }))
      .toEqual({ state: "active" });
  });
});

describe("checks before a turn-on stops anything (CodeRabbit round 1 on #5681)", () => {
  it("refuses an app whose page isn't in the installed release, by Studio's own rule; an app with its page, or with a url, passes", () => {
    const workspace = studio({ observatory: { id: "observatory", name: "Observatory", surface: { entry: "app/observatory.html" } },
      herdr: { id: "herdr", name: "Herdr", surface: { entry: "../shared/herdr.html" } }, notes: { id: "notes", name: "Notes", surface: { entry: "app/notes.html" } },
      web: { id: "web", name: "Web", surface: { url: "https://web.example.test/" } }, bare: { id: "bare", name: "Bare" } }, BASE);
    const apps = path.join(workspace, ".studio-release", "current", "studioApps", "apps");
    fs.mkdirSync(path.join(apps, "notes", "app"), { recursive: true }); fs.writeFileSync(path.join(apps, "notes", "app", "notes.html"), "<p>notes</p>");
    fs.mkdirSync(path.join(apps, "shared"), { recursive: true }); fs.writeFileSync(path.join(apps, "shared", "herdr.html"), "<p>herdr</p>");
    expect(() => checkShippedAppPage(workspace, "observatory")).toThrow(StudioAppIncomplete);
    expect(() => checkShippedAppPage(workspace, "observatory")).toThrow("Observatory can't be turned on here: its page isn't in this Studio's release. Nothing was changed.");
    expect(() => checkShippedAppPage(workspace, "herdr")).not.toThrow();   // Studio joins the entry to the folder with no containment rule
    expect(() => checkShippedAppPage(workspace, "notes")).not.toThrow();
    expect(() => checkShippedAppPage(workspace, "web")).not.toThrow();     // a surface url needs no file
    expect(() => checkShippedAppPage(workspace, "bare")).toThrow(StudioAppIncomplete);   // no url and no entry: Studio's start would fail on it
  });
  it("on Windows, a turn-on is refused before the Studio stops: its helpers' shutdown can't be confirmed there", () => {
    expect(restartRefusal("win32", "Observatory")).toBe("Turning Observatory on needs Studio to restart, which OpenRig can't do safely on Windows yet. Nothing was changed.");
    expect(restartRefusal("linux", "Observatory")).toBeNull();
    expect(restartRefusal("darwin", "Observatory")).toBeNull();
  });
});

describe("what a person sees while a turn-on restarts Studio", () => {
  it("lists each app's own one-line summary when its manifest has one, and none when it doesn't", () => {
    const workspace = studio({
      observatory: { id: "observatory", name: "Observatory", summary: "Watch a team of agents work, live.", surface: { entry: "index.html" } },
      herdr: { id: "herdr", name: "Herdr", summary: "  ", surface: { entry: "index.html" } },
      notes: { id: "notes", name: "Notes", summary: 7, surface: { entry: "index.html" } },
    }, { apps: [], profileKeep: [] });
    expect(shippedStudioApps(workspace)).toEqual([
      { id: "herdr", name: "Herdr", on: false },
      { id: "notes", name: "Notes", on: false },
      { id: "observatory", name: "Observatory", on: false, summary: "Watch a team of agents work, live." },
    ]);
  });
  it("says a turn-on is about to restart Studio, on the event stream open pages hear, then waits so they hear it before Studio stops", async () => {
    const order: string[] = [];
    const emitted: unknown[] = [];
    await announceTurningOn({ id: "observatory", name: "Observatory", on: false },
      (event) => { emitted.push(event); order.push("emit"); },
      async (ms) => { order.push(`wait ${ms}`); });
    expect(emitted).toEqual([{ type: "studio.app_turning_on", id: "observatory", name: "Observatory" }]);
    expect(order).toEqual(["emit", `wait ${TURN_ON_NOTICE_MS}`]);
    expect(TURN_ON_NOTICE_MS).toBe(1_000);
    // An event that can't be recorded never stops the turn-on: the pages then say only that Studio isn't answering.
    order.length = 0;
    await announceTurningOn({ id: "observatory", name: "Observatory", on: false }, () => { throw new Error("db busy"); }, async (ms) => { order.push(`wait ${ms}`); });
    expect(order).toEqual([`wait ${TURN_ON_NOTICE_MS}`]);
  });
});
