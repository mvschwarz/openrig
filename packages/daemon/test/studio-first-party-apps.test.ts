import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync, statSync, symlinkSync, lstatSync, readdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDED_STUDIO_APPS, BASE_STUDIO_APPS, localStudioInitialConfig, offerFirstPartyApps } from "../src/domain/studio-local-composition.js";
import { applyFirstPartyApps } from "../src/domain/studio-startup.js";

// First-party apps added after a Studio was created reach it once: enabled and kept when the installed release has them, recorded
// so a person who removes one never gets it back, and nothing else in the person's studio.json changes.

const all = () => true;

describe("offerFirstPartyApps", () => {
  it("a new Studio already keeps every first-party app; the offer only records them", () => {
    const fresh = localStudioInitialConfig({ project: "/work" });
    const r = offerFirstPartyApps(fresh, null, all);
    expect(r.added).toEqual([]);
    expect(r.apps).toEqual(fresh.apps);
    expect(r.offered).toEqual([...BASE_STUDIO_APPS, ...ADDED_STUDIO_APPS]);
  });

  it("a Studio from before gets each added app once, enabled and kept, beside what it has", () => {
    const before = { apps: ["files", "content", "terminal", "accounts", "team-notes"], profileKeep: ["files", "content", "terminal", "team-notes"] };
    const r = offerFirstPartyApps(before, null, all);
    expect(r.added).toEqual([...ADDED_STUDIO_APPS]);
    expect(r.apps).toEqual([...before.apps, ...ADDED_STUDIO_APPS]);
    expect(r.profileKeep).toEqual([...before.profileKeep, ...ADDED_STUDIO_APPS]);
  });

  it("an app removed after it was offered is never added again", () => {
    const first = offerFirstPartyApps({ apps: ["files"], profileKeep: ["files"] }, null, all);
    const removed = { apps: ["files"], profileKeep: ["files"] };
    const again = offerFirstPartyApps(removed, first.offered, all);
    expect(again.added).toEqual([]);
    expect(again.apps).toEqual(["files"]);
  });

  it("a base app the person removed before the record existed is never brought back", () => {
    const r = offerFirstPartyApps({ apps: ["files", "content"], profileKeep: ["files", "content"] }, null, all);
    expect(r.apps).not.toContain("terminal");
    expect(r.added).not.toContain("terminal");
  });

  it("an app the installed release doesn't have yet isn't offered or recorded, so it's offered when it arrives", () => {
    const r = offerFirstPartyApps({ apps: ["files"], profileKeep: ["files"] }, null, () => false);
    expect(r.added).toEqual([]);
    expect(r.offered).toEqual([...BASE_STUDIO_APPS]);
    expect(offerFirstPartyApps({ apps: ["files"], profileKeep: ["files"] }, r.offered, all).added).toEqual([...ADDED_STUDIO_APPS]);
  });

  it("an app the person enabled but didn't keep is kept once, not duplicated", () => {
    const r = offerFirstPartyApps({ apps: ["files", ...ADDED_STUDIO_APPS], profileKeep: ["files"] }, null, all);
    expect(r.apps.filter((a) => ADDED_STUDIO_APPS.includes(a))).toEqual([...ADDED_STUDIO_APPS]);
    expect(r.profileKeep).toEqual(["files", ...ADDED_STUDIO_APPS]);
  });
});

describe("applyFirstPartyApps — on a Studio's files", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });
  function studio(config: Record<string, unknown>, installed: readonly string[] = ADDED_STUDIO_APPS) {
    const dir = mkdtempSync(join(tmpdir(), "studio-fp-"));
    dirs.push(dir);
    const appsRoot = join(dir, ".studio-release", "current", "studioApps");
    for (const id of installed) { mkdirSync(join(appsRoot, "apps", id), { recursive: true }); writeFileSync(join(appsRoot, "apps", id, "app.json"), "{}"); }
    const runtimeDir = join(dir, ".runtime", "core");
    mkdirSync(runtimeDir, { recursive: true });
    const studioJson = join(dir, "studio.json");
    writeFileSync(studioJson, JSON.stringify({ ...config, appsRoot }, null, 2) + "\n");
    return { dir, appsRoot, runtimeDir, studioJson, read: () => JSON.parse(readFileSync(studioJson, "utf8")) };
  }

  it("adds the new apps once, keeps every other setting, and records the offer", async () => {
    const s = studio({ apps: ["files", "content", "terminal", "accounts"], profileKeep: ["files", "content", "terminal"], roots: { project: "/w" }, chatSeats: ["a@b"] });
    expect(await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).toEqual({ added: [...ADDED_STUDIO_APPS] });
    const after = s.read();
    expect(after.profileKeep).toEqual(["files", "content", "terminal", ...ADDED_STUDIO_APPS]);
    expect(after.roots).toEqual({ project: "/w" });
    expect(after.chatSeats).toEqual(["a@b"]);
    expect(after.appsRoot).toBe(s.appsRoot);
    // The person removes it; the next start leaves it removed.
    writeFileSync(s.studioJson, JSON.stringify({ ...after, apps: ["files"], profileKeep: ["files"] }, null, 2) + "\n");
    expect(await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).toEqual({ added: [] });
    expect(s.read().apps).toEqual(["files"]);
  });

  it("writes nothing to studio.json when nothing is added", async () => {
    const s = studio(localStudioInitialConfig({ project: "/w" }));
    const before = readFileSync(s.studioJson, "utf8");
    expect((await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).added).toEqual([]);
    expect(readFileSync(s.studioJson, "utf8")).toBe(before);
    expect(existsSync(join(s.runtimeDir, "first-party-apps.json"))).toBe(true);
  });

  it("an unreadable studio.json leaves the Studio as it was and says so, never throws", async () => {
    const s = studio({ apps: ["files"] });
    writeFileSync(s.studioJson, "{ not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).toEqual({ added: [] });
    expect(readFileSync(s.studioJson, "utf8")).toBe("{ not json");
    expect(warn).toHaveBeenCalled();
    expect(existsSync(join(s.runtimeDir, "first-party-apps.json"))).toBe(false);
  });

  it("an app not in this release waits for the release that has it", async () => {
    const s = studio({ apps: ["files"], profileKeep: ["files"] }, []);
    expect((await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).added).toEqual([]);
    for (const id of ADDED_STUDIO_APPS) { mkdirSync(join(s.appsRoot, "apps", id), { recursive: true }); writeFileSync(join(s.appsRoot, "apps", id, "app.json"), "{}"); }
    expect((await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir)).added).toEqual([...ADDED_STUDIO_APPS]);
  });

  it("an owner's 0600 studio.json stays 0600, and the offer record keeps its mode too", async () => {
    const s = studio({ apps: ["files"], profileKeep: ["files"] });
    chmodSync(s.studioJson, 0o600);
    writeFileSync(join(s.runtimeDir, "first-party-apps.json"), JSON.stringify({ offered: ["files"] }) + "\n", { mode: 0o600 });
    chmodSync(join(s.runtimeDir, "first-party-apps.json"), 0o600);
    await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir);
    expect(s.read().apps).toEqual(["files", ...ADDED_STUDIO_APPS]);
    expect(statSync(s.studioJson).mode & 0o777).toBe(0o600);
    expect(statSync(join(s.runtimeDir, "first-party-apps.json")).mode & 0o777).toBe(0o600);
  });

  it("a symlinked studio.json stays a link: the file it points to is the one replaced", async () => {
    const s = studio({ apps: ["files"], profileKeep: ["files"] });
    const real = join(s.dir, "real-studio.json");
    renameSync(s.studioJson, real);
    symlinkSync(real, s.studioJson);
    await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir);
    expect(lstatSync(s.studioJson).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).apps).toEqual(["files", ...ADDED_STUDIO_APPS]);
  });

  it("the offer record is replaced whole: no half-written file and no temp file left behind", async () => {
    const s = studio({ apps: ["files"], profileKeep: ["files"] });
    await applyFirstPartyApps(s.dir, s.studioJson, s.appsRoot, s.runtimeDir);
    const rec = JSON.parse(readFileSync(join(s.runtimeDir, "first-party-apps.json"), "utf8"));
    expect(rec.offered).toEqual(expect.arrayContaining([...ADDED_STUDIO_APPS]));
    expect(readdirSync(s.runtimeDir).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(readdirSync(s.dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });
});
