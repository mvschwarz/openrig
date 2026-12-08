import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigStore } from "../../cli/src/config-store.js";
import { listRecapChain, writeSeatRecap, writeSeatRecapAt } from "../src/domain/context-packs/seat-recap-store.js";
import { buildRebuildPrimingChain, releaseRebuildRecapHistory } from "../src/domain/rebuild-priming-chain.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";

const fault = vi.hoisted(() => ({ unlink: false, publish: false, overlapping: undefined as (() => void) | undefined }));
vi.mock("node:fs", async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...fs,
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
      if (fault.unlink && String(args[0]).endsWith(".md")) throw Object.assign(new Error("cleanup denied"), { code: "EACCES" });
      return fs.unlinkSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]).endsWith("RECAP.md")) {
        if (fault.publish) throw new Error("publication failed");
        fault.overlapping?.();
      }
      return fs.renameSync(...args);
    },
  };
});
const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "recap-retention-"));
  roots.push(root);
  return root;
}
const content = (n: number) => `## Decisions\nrecap ${n}`;
const history = (dir: string) => listRecapChain(dir).map(entry => readFileSync(entry.path, "utf8"));
afterEach(() => {
  fault.unlink = false;
  fault.publish = false;
  fault.overlapping = undefined;
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("superseded recap count retention", () => {
  it.each([undefined, 0])("keeps the entire chain when the limit is %s", (keepSuperseded) => {
    const seatDir = fixture();
    for (let n = 0; n < 5; n++) writeSeatRecap({ seatDir, content: content(n), keepSuperseded, now: () => n });
    expect(history(seatDir)).toEqual([0, 1, 2, 3].map(content));
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(4));
  });

  it("keeps the newest N predecessors, excludes the current, and briefs only retained history", () => {
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    for (let n = 0; n < 5; n++) writeSeatRecap({ seatDir, content: content(n), keepSuperseded: 2, now: () => n });
    expect(history(seatDir)).toEqual([content(2), content(3)]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(4));
    const chain = buildRebuildPrimingChain("s@r", { topologyRoot, openrigHome: topologyRoot });
    expect("artifacts" in chain && chain.artifacts.filter(a => a.optional).map(a => readFileSync(a.address, "utf8"))).toEqual([content(3), content(2)]);
  });

  it("never reuses a pruned path across same-timestamp writes or a backwards clock", () => {
    const seatDir = fixture();
    const issued = new Map<string, string>();
    for (let n = 0; n < 8; n++) {
      writeSeatRecap({ seatDir, content: content(n), keepSuperseded: 1, now: () => n < 5 ? 100 : 90 });
      for (const entry of listRecapChain(seatDir)) {
        const bytes = readFileSync(entry.path, "utf8");
        if (issued.has(entry.path)) expect(bytes).toBe(issued.get(entry.path));
        else issued.set(entry.path, bytes);
      }
      if (n > 0) expect(history(seatDir)).toEqual([content(n - 1)]);
    }
    expect(issued.size).toBe(7);
  });

  it("preserves legacy ordering and identity when retention is enabled then disabled", () => {
    const seatDir = fixture();
    const dir = join(seatDir, "recap-superseded");
    mkdirSync(dir);
    writeFileSync(join(seatDir, "RECAP.md"), content(2));
    writeFileSync(join(dir, "RECAP-1000.md"), content(0));
    writeFileSync(join(dir, "RECAP-1000-9.md"), content(1));
    writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1, now: () => 1000 });
    expect(history(seatDir)).toEqual([content(2)]);
    writeSeatRecap({ seatDir, content: content(4), keepSuperseded: 0, now: () => 1000 });
    expect(history(seatDir)).toEqual([content(2), content(3)]);
  });

  it("does not turn post-publication cleanup EACCES into a failed or repeated write", () => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) writeSeatRecap({ seatDir, content: content(n) });
    fault.unlink = true;
    const result = writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1 });
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(3));
    expect(history(seatDir)).toEqual([0, 1, 2].map(content));
    expect(result.warnings.join(" ")).toMatch(/cleanup denied/);
  });

  it("never prunes when publication fails", () => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) writeSeatRecap({ seatDir, content: content(n) });
    fault.publish = true;
    expect(() => writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1 })).toThrow("publication failed");
    expect(history(seatDir)).toEqual([content(0), content(1)]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(2));
  });

  it("coordinates another writer before changing any current or archive bytes", () => {
    const seatDir = fixture();
    writeSeatRecap({ seatDir, content: content(0) });
    fault.overlapping = () => {
      fault.overlapping = undefined;
      expect(() => writeSeatRecap({ seatDir, content: content(99), keepSuperseded: 1 })).toThrow(/busy|another.*write/i);
    };
    writeSeatRecap({ seatDir, content: content(1), keepSuperseded: 1 });
    expect(history(seatDir)).toEqual([content(0)]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(1));
  });

  it("keeps unknown files, directories and links, and explains ineligible archives", () => {
    const seatDir = fixture();
    const dir = join(seatDir, "recap-superseded");
    mkdirSync(dir);
    const outside = join(fixture(), "outside.md");
    writeFileSync(outside, "untouched");
    writeFileSync(join(dir, "notes.md"), "not an archive");
    symlinkSync(outside, join(dir, "RECAP-1.md"));
    mkdirSync(join(dir, "RECAP-2.md"));
    writeFileSync(join(seatDir, "RECAP.md"), content(0));
    writeSeatRecap({ seatDir, content: content(1), now: () => 3 });
    const result = writeSeatRecap({ seatDir, content: content(2), keepSuperseded: 1, now: () => 4 });
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(["notes.md", "RECAP-1.md", "RECAP-2.md"]));
    expect(result.warnings.join(" ")).toMatch(/eligible|regular|link/i);
  });

  it("keeps the newest eligible recap even if an ineligible path sorts above it", () => {
    const seatDir = fixture();
    writeSeatRecap({ seatDir, content: content(0), now: () => 1 });
    writeSeatRecap({ seatDir, content: content(1), now: () => 2 });
    const chain = join(seatDir, "recap-superseded");
    const ineligible = join(chain, "RECAP-3.md");
    mkdirSync(ineligible);
    // With the new archive and protected unknown, the two requested eligible archives must still be present.
    const result = writeSeatRecap({ seatDir, content: content(2), now: () => 3, keepSuperseded: 2 });
    expect(readdirSync(chain)).toHaveLength(3);
    expect(result.warnings.join(" ")).toContain(ineligible);
  });

  it("applies the normal setting at the shared topology-addressed store", () => {
    const topologyRoot = fixture();
    mkdirSync(join(topologyRoot, "rigs", "r"), { recursive: true });
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    for (let n = 0; n < 4; n++) writeSeatRecapAt({ topologyRoot, rig: "r", seat: "s", content: content(n) });
    expect(history(join(topologyRoot, "rigs", "r", "seats", "s"))).toEqual([content(2)]);
  });

  it("protects the actual declared rebuild history until each registered reader releases it", () => {
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    for (let n = 0; n < 4; n++) writeSeatRecap({ seatDir, content: content(n), now: () => n });
    const opts = { topologyRoot, openrigHome: topologyRoot };
    const first = buildRebuildPrimingChain("s@r", opts, "reader-one");
    buildRebuildPrimingChain("s@r", opts, "reader-two");
    if (!("artifacts" in first)) throw new Error(first.emptyReason);
    const declared = first.artifacts.filter(a => a.optional).map(a => a.address);
    writeSeatRecap({ seatDir, content: content(4), keepSuperseded: 1 });
    expect(declared.map(path => readFileSync(path, "utf8"))).toEqual([content(2), content(1), content(0)]);
    releaseRebuildRecapHistory("s@r", topologyRoot, "reader-one");
    writeSeatRecap({ seatDir, content: content(5), keepSuperseded: 1 });
    expect(history(seatDir)).toHaveLength(5);
    releaseRebuildRecapHistory("s@r", topologyRoot, "reader-two");
    writeSeatRecap({ seatDir, content: content(6), keepSuperseded: 1 });
    expect(history(seatDir)).toEqual([content(5)]);
  });

  it("never declares unprotected history during a concurrent write", () => {
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    writeSeatRecap({ seatDir, content: content(0) });
    fault.overlapping = () => {
      fault.overlapping = undefined;
      expect(buildRebuildPrimingChain("s@r", { topologyRoot, openrigHome: topologyRoot }, "reader"))
        .toMatchObject({ historyGap: expect.stringContaining("busy"), artifacts: expect.any(Array) });
    };
    writeSeatRecap({ seatDir, content: content(1), keepSuperseded: 1 });
    expect(history(seatDir)).toEqual([content(0)]);
  });

  it("uses the same normal setting, defaults and validation on CLI and daemon", () => {
    const file = join(fixture(), "settings.json");
    const cli = new ConfigStore(file);
    const daemon = new SettingsStore(file);
    expect(cli.resolveWithSource("retention.recaps_keep").value).toBe(0);
    expect(daemon.resolveOne("retention.recaps_keep").value).toBe(0);
    cli.set("retention.recaps_keep", "2");
    expect(daemon.resolveOne("retention.recaps_keep").value).toBe(2);
    daemon.set("retention.recaps_keep", "0");
    expect(cli.resolveWithSource("retention.recaps_keep").value).toBe(0);
    for (const invalid of ["-1", "1.5", "1e2", "NaN", "9007199254740992"]) {
      expect(() => cli.set("retention.recaps_keep", invalid)).toThrow();
      expect(() => daemon.set("retention.recaps_keep", invalid)).toThrow();
    }
  });
});
