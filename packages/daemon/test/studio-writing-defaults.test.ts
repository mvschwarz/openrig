import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareNewStudioWriting, studioVersionedRoots } from "../src/domain/studio-startup.js";

// Writing in 0.8.0: a NEW Studio gets its own writing folder, in Git when Git is there; an existing Studio keeps its roots.
describe("a new Studio's writing folder", () => {
  let dir: string, studio: string, writing: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-writing-"));
    studio = path.join(dir, "studio"); writing = path.join(studio, "data", "writing");
    fs.mkdirSync(studio, { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeGit = (folder: string) => { fs.mkdirSync(path.join(folder, ".git")); return Promise.resolve(); };

  it("is made and put in its own Git repository when no Studio exists yet", async () => {
    const inits: string[] = [];
    const result = await prepareNewStudioWriting(studio, writing, (f) => { inits.push(f); return fakeGit(f); });
    expect(result).toEqual({ created: true, versioned: true });
    expect(inits).toEqual([writing]);
    expect(fs.statSync(writing).isDirectory()).toBe(true);
    expect(await studioVersionedRoots({ project: "/work", writing }, writing)).toEqual(["writing"]);
  });

  it("is neither made nor added for an existing Studio", async () => {
    fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ roots: { project: "/work" } }));
    let inits = 0;
    expect(await prepareNewStudioWriting(studio, writing, () => { inits++; return Promise.resolve(); })).toEqual({ created: false, versioned: false });
    expect(inits).toBe(0);
    expect(fs.existsSync(writing)).toBe(false);
    expect(await studioVersionedRoots({ project: "/work" }, writing)).toEqual([]);
  });

  it("still exists and saves without history when Git is missing or its init fails, and says why", async () => {
    const missing = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    const noGit = await prepareNewStudioWriting(studio, writing, () => Promise.reject(missing));
    expect(noGit).toMatchObject({ created: true, versioned: false });
    expect(noGit.note).toContain("Git isn't installed");
    expect(fs.statSync(writing).isDirectory()).toBe(true);
    expect(await studioVersionedRoots({ writing }, writing)).toEqual([]);

    fs.rmSync(writing, { recursive: true });
    const failed = await prepareNewStudioWriting(studio, writing, () => Promise.reject(new Error("permission denied")));
    expect(failed).toMatchObject({ created: true, versioned: false });
    expect(failed.note).toContain("git init failed: permission denied");
  });

  it("keeps an existing repository in that folder and makes no second one", async () => {
    fs.mkdirSync(path.join(writing, ".git"), { recursive: true });
    let inits = 0;
    expect(await prepareNewStudioWriting(studio, writing, () => { inits++; return Promise.resolve(); })).toEqual({ created: true, versioned: true });
    expect(inits).toBe(0);
  });

  it("never versions a writing root the person points elsewhere, even a Git repository", async () => {
    const own = path.join(dir, "their-repo");
    fs.mkdirSync(path.join(own, ".git"), { recursive: true });
    fs.mkdirSync(path.join(writing, ".git"), { recursive: true });
    expect(await studioVersionedRoots({ writing: own }, writing)).toEqual([]);
    expect(await studioVersionedRoots({ writing }, undefined)).toEqual([]);
  });

  it("makes a real repository with the default git init when Git is installed", async () => {
    const result = await prepareNewStudioWriting(studio, writing);
    if (result.versioned) expect(fs.existsSync(path.join(writing, ".git"))).toBe(true);
    else expect(result.note).toMatch(/keeps no version history/);
    expect(fs.existsSync(path.join(studio, ".git"))).toBe(false);
  });
});
