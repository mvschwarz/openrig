// `rig daemon rig-links`: read a home's seat rig links, and point them at another installed OpenRig CLI with no daemon
// running (the step before starting a release that doesn't point them itself). The home is this worker's hermetic one.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonCommand } from "../src/commands/daemon.js";
import { OPENRIG_DIR } from "../src/daemon-lifecycle.js";

const home = path.resolve(OPENRIG_DIR);
const seatBin = path.join(home, "run", "seat-bin");
const roots: string[] = [];
// Only ever this worker's fixture home (the hermetic setup marks it): the cleanup below removes its seat rig links.
beforeAll(() => { if (!fs.existsSync(path.join(home, ".openrig-fixture"))) throw new Error(`not a test home: ${home}`); });
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  fs.rmSync(seatBin, { recursive: true, force: true });
  fs.rmSync(path.join(home, "run", "seat-bin-links.json"), { force: true });
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function installs() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rig-links-cli-"))); roots.push(root);
  const install = (name: string) => {
    const pkg = path.join(root, name, "@openrig", "cli");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: name, bin: { rig: "dist/bin.js" } }));
    fs.writeFileSync(path.join(pkg, "dist", "bin.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    return { pkg, entry: path.join(pkg, "dist", "bin.js") };
  };
  const folderFor = (cli: string) => {
    const folder = path.join(seatBin, createHash("sha256").update(cli).digest("hex"));
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(cli, path.join(folder, "rig"));
    return folder;
  };
  return { root, older: install("0.8.5"), newer: install("0.8.6"), folderFor };
}

async function rig(...args: string[]) {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await new Command().addCommand(daemonCommand()).parseAsync(["node", "rig", "daemon", "rig-links", ...args]);
  return { out: out.mock.calls.flat().join("\n"), err: err.mock.calls.flat().join("\n"), code: process.exitCode };
}

describe.skipIf(process.platform === "win32")("rig daemon rig-links", () => {
  it("lists where each link leads and names one it leaves as it is", async () => {
    const f = installs();
    const made = f.folderFor(f.newer.entry);
    const changed = path.join(seatBin, createHash("sha256").update(f.older.entry).digest("hex"));
    fs.mkdirSync(changed); fs.symlinkSync(path.join(f.root, "elsewhere"), path.join(changed, "rig"));
    const result = await rig();
    expect(result.out).toContain(`${made}: rig -> ${f.newer.entry}`);
    expect(result.out).toContain(`${changed}: rig -> ${path.join(f.root, "elsewhere")} (left as it is: its rig link was changed by something other than OpenRig)`);
    expect(result.code).toBeUndefined();
  });

  it("points every link OpenRig made at an earlier install named by its package folder, leaving others", async () => {
    const f = installs();
    const made = f.folderFor(f.newer.entry);
    const extra = f.folderFor(path.join(f.root, "third", "bin.js"));
    fs.writeFileSync(path.join(extra, "notes.txt"), "mine\n");
    const result = await rig("--point-to", f.older.pkg);
    expect(fs.readlinkSync(path.join(made, "rig"))).toBe(f.older.entry);
    expect(fs.readlinkSync(path.join(extra, "rig"))).toBe(path.join(f.root, "third", "bin.js"));
    expect(fs.readdirSync(extra).sort()).toEqual(["notes.txt", "rig"]);
    expect(result.out).toContain(`pointed ${made}/rig at ${f.older.entry} (it led to ${f.newer.entry})`);
    expect(result.out).toContain(`left ${extra} as it is: it holds notes.txt besides rig`);
    expect(result.out).toContain(`Rig links in ${home}: 1 pointed at ${f.older.entry}, 0 already there, 1 left as they are, 0 not pointed.`);
    expect(result.code).toBeUndefined();
  });

  it("takes the rig entry file too, and reports JSON", async () => {
    const f = installs();
    const made = f.folderFor(f.newer.entry);
    const result = await rig("--point-to", f.older.entry, "--json");
    expect(JSON.parse(result.out)).toEqual({ home, cli: f.older.entry,
      results: [{ folder: made, outcome: "pointed", from: f.newer.entry, to: f.older.entry }] });
  });

  it("refuses a path that isn't an OpenRig CLI and changes nothing", async () => {
    const f = installs();
    const made = f.folderFor(f.newer.entry);
    const other = path.join(f.root, "tool"); fs.writeFileSync(other, "#!/bin/sh\n", { mode: 0o755 });
    for (const given of [other, path.join(f.root, "missing"), path.join(f.older.pkg, "package.json")]) {
      const result = await rig("--point-to", given);
      expect(result.code).toBe(1);
      expect(result.err).toContain(`${given} isn't an OpenRig CLI`);
      expect(fs.readlinkSync(path.join(made, "rig"))).toBe(f.newer.entry);
      process.exitCode = undefined;
    }
  });

  it("says so when the home has no seat rig links", async () => {
    expect((await rig()).out).toBe(`No seat rig links in ${home}.`);
  });
});
