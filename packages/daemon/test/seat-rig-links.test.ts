import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { listSeatRigLinks, ownedSeatRigLink, pointSeatRigLinks, seatRigLinkLines, seatRigLinksRecordPath, realSeatRigLinkOps } from "../src/domain/seat-rig-links.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A home with two OpenRig CLI installs side by side, as an upgrade to a new install folder leaves them. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "seat-rig-links-")); roots.push(root);
  const home = path.join(root, "home");
  const seatBin = path.join(home, "run", "seat-bin");
  mkdirSync(seatBin, { recursive: true });
  const install = (name: string) => {
    const dir = path.join(root, name, "node_modules", "@openrig", "cli");
    mkdirSync(path.join(dir, "dist"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@openrig/cli", version: name, bin: { rig: "dist/bin.js" } }));
    writeFileSync(path.join(dir, "dist", "bin.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    return path.join(dir, "dist", "bin.js");
  };
  const oldCli = install("old"), newCli = install("new");
  /** The folder a launch makes for `cli`, with its link, as rigBin makes it. */
  const launchFolder = (cli: string) => {
    const folder = path.join(seatBin, sha(cli));
    mkdirSync(folder, { recursive: true });
    symlinkSync(cli, path.join(folder, "rig"));
    return folder;
  };
  return { root, home, seatBin, oldCli, newCli, launchFolder };
}

describe("pointSeatRigLinks: a home's seat rig links follow the daemon's CLI", () => {
  it("points a link a launch made for an earlier install at the new CLI, and records it", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    const results = pointSeatRigLinks(f.home, f.newCli);
    expect(results).toEqual([{ folder, outcome: "pointed", from: f.oldCli, to: f.newCli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.newCli);
    // The folder stays rig-only, so an earlier release's own check still reads it as its folder.
    expect(readdirSync(folder)).toEqual(["rig"]);
    expect(JSON.parse(readFileSync(seatRigLinksRecordPath(f.home), "utf8"))).toEqual({ version: 1, pointed: { [path.basename(folder)]: f.newCli } });
    // No temporary link is left behind.
    expect(readdirSync(path.join(f.home, "run")).sort()).toEqual(["seat-bin", "seat-bin-links.json"]);
  });

  it("points no link at a CLI entry that can't run, leaves each where it led, and says why", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    chmodSync(f.newCli, 0o644);
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "failed", why: `${f.newCli} isn't a file that can run` }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
    expect(existsSync(seatRigLinksRecordPath(f.home))).toBe(false);
  });

  it("leaves a link that already leads to the daemon's CLI as it is", () => {
    const f = fixture();
    const folder = f.launchFolder(f.newCli);
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "current", cli: f.newCli }]);
    expect(existsSync(seatRigLinksRecordPath(f.home))).toBe(false);
  });

  it("points a link whose old install is gone (a dangling link a launch made)", () => {
    const f = fixture();
    const gone = path.join(f.root, "removed", "node_modules", "@openrig", "cli", "dist", "bin.js");
    const folder = f.launchFolder(gone);
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "pointed", from: gone, to: f.newCli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.newCli);
  });

  it("follows a link it pointed before: the record identifies it, and pointing it home drops the record", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    pointSeatRigLinks(f.home, f.newCli);
    // A later start of the earlier install (a re-pointing release) points it back to the CLI its folder is named for.
    expect(pointSeatRigLinks(f.home, f.oldCli)).toEqual([{ folder, outcome: "pointed", from: f.newCli, to: f.oldCli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
    expect(JSON.parse(readFileSync(seatRigLinksRecordPath(f.home), "utf8"))).toEqual({ version: 1, pointed: {} });
  });

  it.each([
    ["a link someone changed", (f: ReturnType<typeof fixture>) => {
      const folder = path.join(f.seatBin, sha(f.oldCli)); mkdirSync(folder);
      const mine = path.join(f.root, "my-rig"); writeFileSync(mine, "#!/bin/sh\n", { mode: 0o755 });
      symlinkSync(mine, path.join(folder, "rig"));
      return { folder, why: "its rig link was changed by something other than OpenRig" };
    }],
    ["a folder holding more than rig", (f: ReturnType<typeof fixture>) => {
      const folder = f.launchFolder(f.oldCli); writeFileSync(path.join(folder, "node"), "#!/bin/sh\n", { mode: 0o755 });
      return { folder, why: "it holds node besides rig" };
    }],
    ["a rig that is a file, not a link", (f: ReturnType<typeof fixture>) => {
      const folder = path.join(f.seatBin, sha(f.oldCli)); mkdirSync(folder);
      writeFileSync(path.join(folder, "rig"), "#!/bin/sh\n", { mode: 0o755 });
      return { folder, why: "its rig isn't a link" };
    }],
    ["a relative link", (f: ReturnType<typeof fixture>) => {
      const folder = path.join(f.seatBin, sha("bin.js")); mkdirSync(folder);
      symlinkSync("bin.js", path.join(folder, "rig"));
      return { folder, why: "its rig link names a relative path" };
    }],
    ["a folder whose name OpenRig doesn't give", (f: ReturnType<typeof fixture>) => {
      const folder = path.join(f.seatBin, "my-pinned-rig"); mkdirSync(folder);
      symlinkSync(f.oldCli, path.join(folder, "rig"));
      return { folder, why: "its name isn't one OpenRig gives a seat rig folder" };
    }],
    ["an empty folder", (f: ReturnType<typeof fixture>) => {
      const folder = path.join(f.seatBin, sha(f.oldCli)); mkdirSync(folder);
      return { folder, why: "it has no rig" };
    }],
  ] as const)("keeps and names %s", (_kind, make) => {
    const f = fixture();
    const { folder, why } = make(f);
    const before = readdirSync(folder).map((name) => {
      const file = path.join(folder, name);
      return lstatSync(file).isSymbolicLink() ? `${name}->${readlinkSync(file)}` : name;
    });
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "kept", why }]);
    expect(readdirSync(folder).map((name) => {
      const file = path.join(folder, name);
      return lstatSync(file).isSymbolicLink() ? `${name}->${readlinkSync(file)}` : name;
    })).toEqual(before);
  });

  it("keeps a link the record names a different target for (pointed by OpenRig, then changed)", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    pointSeatRigLinks(f.home, f.newCli);
    const elsewhere = path.join(f.root, "elsewhere-rig"); writeFileSync(elsewhere, "#!/bin/sh\n", { mode: 0o755 });
    rmSync(path.join(folder, "rig")); symlinkSync(elsewhere, path.join(folder, "rig"));
    expect(pointSeatRigLinks(f.home, f.oldCli)).toEqual([{ folder, outcome: "kept", why: "its rig link was changed by something other than OpenRig" }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(elsewhere);
  });

  it("handles every folder in one pass and limits itself to one folder when asked", () => {
    const f = fixture();
    const a = f.launchFolder(f.oldCli);
    const third = path.join(f.root, "third", "bin.js");
    const b = f.launchFolder(third);
    expect(pointSeatRigLinks(f.home, f.newCli, { only: a })).toEqual([{ folder: a, outcome: "pointed", from: f.oldCli, to: f.newCli }]);
    expect(readlinkSync(path.join(b, "rig"))).toBe(third);
    const all = pointSeatRigLinks(f.home, f.newCli);
    expect(all).toEqual(expect.arrayContaining([
      { folder: a, outcome: "current", cli: f.newCli },
      { folder: b, outcome: "pointed", from: third, to: f.newCli },
    ]));
  });

  it("points nothing it would have to record when the record can't be written", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    const ops = { ...realSeatRigLinkOps, writeFile: () => { throw new Error("read-only"); } };
    expect(pointSeatRigLinks(f.home, f.newCli, { ops })).toEqual([{ folder, outcome: "failed", why: "the record of links OpenRig points couldn't be written (read-only)" }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
  });

  it("leaves a record it can't read as it is, so no entry in it is lost, and names the link that needed one", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    writeFileSync(seatRigLinksRecordPath(f.home), "{ not a record");
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "failed",
      why: expect.stringMatching(/^the record of links OpenRig points can't be read \(.+\), so it was left as it is: fix or remove .+seat-bin-links\.json \(removing it forgets the links OpenRig pointed before\)$/) }]);
    expect(readFileSync(seatRigLinksRecordPath(f.home), "utf8")).toBe("{ not a record");
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
  });

  it("reports a link it couldn't point and leaves it as it was", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    // Only the link's own replacement fails; the record (written first, also by a rename) is written.
    const ops = { ...realSeatRigLinkOps, rename: (from: string, to: string) => {
      if (path.basename(to) === "rig") throw new Error("EXDEV");
      realSeatRigLinkOps.rename(from, to);
    } };
    expect(pointSeatRigLinks(f.home, f.newCli, { ops })).toEqual([{ folder, outcome: "failed", why: "its rig link couldn't be replaced (EXDEV)" }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
    expect(readdirSync(path.join(f.home, "run")).filter((name) => name.startsWith("."))).toEqual([]);
    expect(readdirSync(f.seatBin).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("makes the new link on seat-bin's own file system, so a seat-bin linked to another one is still pointed", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    // seat-bin on another file system: a rename between it and anywhere outside it fails, as rename(2) does across devices.
    const inSeatBin = (file: string) => file.startsWith(f.seatBin + path.sep);
    const ops = { ...realSeatRigLinkOps, rename: (from: string, to: string) => {
      if (inSeatBin(from) !== inSeatBin(to)) throw new Error("EXDEV: cross-device link not permitted");
      realSeatRigLinkOps.rename(from, to);
    } };
    expect(pointSeatRigLinks(f.home, f.newCli, { ops })).toEqual([{ folder, outcome: "pointed", from: f.oldCli, to: f.newCli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.newCli);
    expect(readdirSync(folder)).toEqual(["rig"]);
    expect(readdirSync(f.seatBin).filter((name) => name.startsWith("."))).toEqual([]);
    expect(JSON.parse(readFileSync(seatRigLinksRecordPath(f.home), "utf8"))).toEqual({ version: 1, pointed: { [path.basename(folder)]: f.newCli } });
  });

  // The same on a real second file system, where the machine has one (/dev/shm on Linux, a memory file system).
  const shm = "/dev/shm";
  const otherDevice = (() => { try { return existsSync(shm) && statSync(shm).dev !== statSync(tmpdir()).dev; } catch { return false; } })();
  it.skipIf(!otherDevice)("points a link in a seat-bin that is a link into another file system", () => {
    const f = fixture();
    const elsewhere = mkdtempSync(path.join(shm, "seat-bin-")); roots.push(elsewhere);
    rmSync(f.seatBin, { recursive: true });
    symlinkSync(elsewhere, f.seatBin);
    const folder = f.launchFolder(f.oldCli);
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([{ folder, outcome: "pointed", from: f.oldCli, to: f.newCli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.newCli);
    expect(readdirSync(folder)).toEqual(["rig"]);
    expect(readdirSync(elsewhere).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it.each([
    ["pointed back at the CLI its folder is named for (a rollback)", (f: ReturnType<typeof fixture>) => f.oldCli],
    ["pointed at a third CLI (a later upgrade)", (f: ReturnType<typeof fixture>) => {
      // A CLI entry that can run, since links are pointed only at one.
      const third = path.join(f.root, "third", "bin.js");
      mkdirSync(path.dirname(third), { recursive: true });
      writeFileSync(third, "#!/usr/bin/env node\n", { mode: 0o755 });
      return third;
    }],
  ] as const)("keeps a link it pointed before as its own when %s fails, so the next start points it", (_kind, target) => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    pointSeatRigLinks(f.home, f.newCli);
    const cli = target(f);
    const failing = { ...realSeatRigLinkOps, rename: (from: string, to: string) => {
      if (path.basename(to) === "rig") throw new Error("EIO");
      realSeatRigLinkOps.rename(from, to);
    } };
    expect(pointSeatRigLinks(f.home, cli, { ops: failing })).toEqual([{ folder, outcome: "failed", why: "its rig link couldn't be replaced (EIO)" }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.newCli);
    // The next start, the file system working again: the link is still OpenRig's, and it's pointed.
    expect(pointSeatRigLinks(f.home, cli)).toEqual([{ folder, outcome: "pointed", from: f.newCli, to: cli }]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(cli);
    expect(JSON.parse(readFileSync(seatRigLinksRecordPath(f.home), "utf8")))
      .toEqual({ version: 1, pointed: cli === f.oldCli ? {} : { [path.basename(folder)]: cli } });
  });

  it("does nothing on Windows, where seat folders hold scripts", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    expect(pointSeatRigLinks(f.home, f.newCli, { platform: "win32" })).toEqual([]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
  });

  it("reads a home with no seat links as nothing to do", () => {
    const f = fixture();
    rmSync(f.seatBin, { recursive: true });
    expect(pointSeatRigLinks(f.home, f.newCli)).toEqual([]);
    expect(listSeatRigLinks(f.home)).toEqual([]);
  });

  it("reports a seat-bin folder it can't read, never nothing to do, and changes nothing", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    const denied = { ...realSeatRigLinkOps, readdir: (dir: string) => {
      if (dir === f.seatBin) throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), { code: "EACCES" });
      return realSeatRigLinkOps.readdir(dir);
    } };
    const why = `it can't be read (EACCES: permission denied, scandir '${f.seatBin}')`;
    const results = pointSeatRigLinks(f.home, f.newCli, { ops: denied });
    expect(results).toEqual([{ folder: f.seatBin, outcome: "failed", scan: true, why }]);
    expect(seatRigLinkLines(results)).toEqual([`couldn't check the seat rig links in ${f.seatBin}: ${why}`]);
    expect(readlinkSync(path.join(folder, "rig"))).toBe(f.oldCli);
    expect(listSeatRigLinks(f.home, { ops: denied })).toEqual([{ folder: f.seatBin, target: null, owned: false, why: `${why}, so its links can't be listed` }]);
  });
});

describe("ownedSeatRigLink", () => {
  it("identifies a launch's link by its folder name and an earlier pointing by the record", () => {
    const f = fixture();
    const folder = f.launchFolder(f.oldCli);
    expect(ownedSeatRigLink(folder, {})).toEqual({ ok: true, target: f.oldCli });
    rmSync(path.join(folder, "rig")); symlinkSync(f.newCli, path.join(folder, "rig"));
    expect(ownedSeatRigLink(folder, {})).toEqual({ ok: false, why: "its rig link was changed by something other than OpenRig" });
    expect(ownedSeatRigLink(folder, { [path.basename(folder)]: f.newCli })).toEqual({ ok: true, target: f.newCli });
  });
});
