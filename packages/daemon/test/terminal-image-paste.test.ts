// Image paste into an agent's terminal (terminal/image-paste.ts): images only by their bytes, 10 MB, one new owner-only file under the
// daemon's state folder per paste.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeImage, uploadsDir, writeImage, IMAGE_MAX_BYTES } from "../src/terminal/image-paste.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);

describe("image paste", () => {
  it("keeps the new picture and evicts the oldest write when names share a second", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-paste-same-second-"));
    try {
      const at = new Date("2026-12-24T22:00:00Z");
      for (let i = 0; i < 50; i++) {
        const file = writeImage(dir, PNG, "png", at, `z${i}`);
        fs.utimesSync(file, new Date(1000 + i * 1000), new Date(1000 + i * 1000));
      }
      const newest = writeImage(dir, JPEG, "jpg", at, "aaaaaa");
      expect(fs.existsSync(newest)).toBe(true);
      expect(fs.readdirSync(dir)).toHaveLength(50);
      expect(fs.existsSync(path.join(dir, "pasted-20261224T220000-z0.png"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "pasted-20261224T220000-z49.png"))).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("reads PNG and JPEG by their bytes (a data: URL header is ignored) and refuses anything else", () => {
    expect(decodeImage(PNG.toString("base64"))).toMatchObject({ ext: "png", type: "image/png" });
    expect(decodeImage(`data:image/jpeg;base64,${JPEG.toString("base64")}`)).toMatchObject({ ext: "jpg" });
    expect(decodeImage(`data:image/png;base64,${Buffer.from("#!/bin/sh\nrm -rf ~\n").toString("base64")}`)).toEqual({ error: "image_not_supported" });
    expect(decodeImage("")).toEqual({ error: "image_required" });
    expect(decodeImage(42)).toEqual({ error: "image_required" });
    expect(decodeImage("not base64 !!")).toEqual({ error: "image_required" });
  });

  it("refuses more than 10 MB", () => {
    const big = Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES, 0)]);
    expect(decodeImage(big.toString("base64"))).toEqual({ error: "image_too_large" });
  });

  it("writes one new owner-only file per paste under <home>/uploads/<session>, never overwriting", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-paste-"));
    try {
      const dir = uploadsDir(home, "dev@rig");
      expect(dir).toBe(path.join(home, "uploads", "dev@rig"));
      expect(uploadsDir(home, "../../etc/x")).toBe(path.join(home, "uploads", ".._.._etc_x"));
      for (const bad of ["..", ".", ""]) expect(uploadsDir(home, bad)).toBe(path.join(home, "uploads", "session"));
      const at = new Date("2026-12-24T21:15:00Z");
      const a = writeImage(dir, PNG, "png", at, "aaaaaa");
      expect(path.dirname(a)).toBe(dir);
      expect(fs.readFileSync(a).equals(PNG)).toBe(true);
      expect(fs.statSync(a).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(() => writeImage(dir, JPEG, "png", at, "aaaaaa")).toThrow();
      // Only the newest 50 are kept, and nothing else in the folder is touched.
      fs.writeFileSync(path.join(dir, "notes.txt"), "mine");
      for (let i = 0; i < 60; i++) writeImage(dir, PNG, "png", new Date(Date.UTC(2026, 11, 24, 22, 0, i)), `r${i}`);
      const kept = fs.readdirSync(dir).filter((f) => f.startsWith("pasted-")).sort();
      expect(kept.length).toBe(50);
      expect(kept.at(-1)).toContain("r59");
      expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

// A new file that cannot be created must not evict an already accepted picture.
it("keeps all accepted pictures when an exclusive new write fails at the retention limit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-paste-full-"));
  try {
    const at = new Date("2026-12-24T22:00:00Z");
    for (let i = 0; i < 50; i++) writeImage(dir, Buffer.from(`accepted-${i}`), "png", at, `r${i}`);
    const before = fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name)).toString("hex")]);
    expect(() => writeImage(dir, PNG, "png", at, "r49")).toThrow();
    expect(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name)).toString("hex")])).toEqual(before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


it("returns the completed new picture when an older matching entry has vanished", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-paste-vanished-"));
  try {
    fs.symlinkSync(path.join(dir, "missing-target"), path.join(dir, "pasted-20261224T210000-old.png"));
    const file = writeImage(dir, PNG, "png", new Date("2026-12-24T22:00:00Z"), "fresh");
    expect(fs.readFileSync(file)).toEqual(PNG);
    expect(fs.existsSync(path.join(dir, "pasted-20261224T210000-old.png"))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
