import { afterEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import Database from "better-sqlite3";
import { ConfigStore } from "../../cli/src/config-store.js";
import { listRecapChain, snapshotRecapHistory, retireRebuildRecapHistory, writeSeatRecap, writeSeatRecapAt } from "../src/domain/context-packs/seat-recap-store.js";
import { buildRebuildPrimingChain } from "../src/domain/rebuild-priming-chain.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";

const fault = vi.hoisted(() => ({ unlink: false, publish: false, failCopyTo: "" }));
vi.mock("node:fs", async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...fs,
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
      if (String(args[1]) === fault.failCopyTo) throw Object.assign(new Error("snapshot copy failed"), { code: "EIO" });
      return fs.copyFileSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
      if (fault.unlink && String(args[0]).endsWith(".md")) throw Object.assign(new Error("cleanup denied"), { code: "EACCES" });
      return fs.unlinkSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (fault.publish && String(args[1]).endsWith("RECAP.md")) throw new Error("publication failed");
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
const storeUrl = new URL("../src/domain/context-packs/seat-recap-store.ts", import.meta.url).href;

it.each(["generation", null])("uses live stable history without rebuild copies when retention is off (%s)", async (generation) => {
  vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "0");
  const topologyRoot = fixture();
  const seatDir = join(topologyRoot, "rigs", "test", "seats", "dev");
  mkdirSync(seatDir, { recursive: true });
  await writeSeatRecap({ seatDir, content: content(0) });
  await writeSeatRecap({ seatDir, content: content(1) });
  const chain = await buildRebuildPrimingChain("dev@test", { topologyRoot, openrigHome: topologyRoot }, generation);
  expect(chain).toMatchObject({ artifacts: expect.arrayContaining([{ address: listRecapChain(seatDir)[0]!.path, label: expect.any(String), optional: true }]) });
  expect(chain).not.toHaveProperty("historyGap");
  expect(readdirSync(seatDir)).not.toContain(".recap-rebuilds");
});

it.each(["root link", "generation link", "invalid generation"])("retirement keeps unsafe paths untouched (%s)", (kind) => {
  const seatDir = fixture();
  const outside = fixture();
  writeFileSync(join(outside, "keep.md"), "untouched");
  const root = join(seatDir, ".recap-rebuilds");
  if (kind === "root link") symlinkSync(outside, root);
  else {
    mkdirSync(root);
    if (kind === "generation link") symlinkSync(outside, join(root, "reader"));
  }
  expect(retireRebuildRecapHistory(seatDir, kind === "invalid generation" ? "../outside" : "reader").join(" ")).toContain("retained");
  expect(readFileSync(join(outside, "keep.md"), "utf8")).toBe("untouched");
});

it("keeps required rebuild artifacts and reports a gap when retention policy cannot be read", async () => {
  const root = fixture();
  const setting = vi.spyOn(SettingsStore.prototype, "resolveOne").mockImplementationOnce(() => { throw new Error("policy unavailable"); });
  try {
    const chain = await buildRebuildPrimingChain("dev@test", { topologyRoot: root, openrigHome: root }, "reader");
    expect(chain).toMatchObject({
      artifacts: expect.arrayContaining([expect.objectContaining({ address: join(root, "rigs", "test", "seats", "dev", "RECAP.md") })]),
      historyGap: expect.stringContaining("policy unavailable"),
    });
  } finally { setting.mockRestore(); }
});

function startWriter(seatDir: string, n: number, keep: number, pause: boolean) {
  const source = `
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    import { writeSeatRecap } from ${JSON.stringify(storeUrl)};
    const [seatDir, content, keep, pause] = process.argv.slice(1);
    process.send("started");
    await writeSeatRecap({ seatDir, content, keepSuperseded: Number(keep), now() {
      if (pause === "true") {
        process.send("archiving");
        const gate = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 10000;
        while (!existsSync(join(seatDir, "continue"))) {
          if (Date.now() > deadline) throw new Error("test did not release the writer");
          Atomics.wait(gate, 0, 0, 10);
        }
      }
      return pause === "true" ? 10 : 11;
    } });
    process.disconnect();
  `;
  return startRecapProcess(source, [seatDir, content(n), String(keep), String(pause)]);
}

function startSnapshot(seatDir: string) {
  return startRecapProcess(`
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    const [seatDir] = process.argv.slice(1);
    const copyFile = fs.copyFileSync;
    fs.copyFileSync = (...args) => {
      process.send("copying");
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(join(seatDir, "continue"))) {
        if (Date.now() > deadline) throw new Error("test did not release the snapshot");
        Atomics.wait(gate, 0, 0, 10);
      }
      return copyFile(...args);
    };
    syncBuiltinESMExports();
    const { snapshotRecapHistory } = await import(${JSON.stringify(storeUrl)});
    const entries = await snapshotRecapHistory(seatDir, "delayed-reader");
    process.send(entries.map(entry => fs.readFileSync(entry.path, "utf8")).join("\\n"));
    process.disconnect();
  `, [seatDir]);
}

function startRecapProcess(source: string, args: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source, ...args],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  child.stderr?.on("data", chunk => { diagnostics += String(chunk); });
  const exit = once(child, "exit");
  const reached = (phase: string) => Promise.race([
    new Promise<void>(resolve => {
      child.on("message", function onMessage(message) {
        if (message !== phase) return;
        child.off("message", onMessage);
        resolve();
      });
    }),
    exit.then(() => { throw new Error(`recap process exited before ${phase}: ${diagnostics}`); }),
  ]);
  return { child, exit, reached, diagnostics: () => diagnostics };
}
afterEach(() => {
  fault.unlink = false;
  fault.publish = false;
  fault.failCopyTo = "";
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("superseded recap count retention", () => {
  it.each([0, 1])("allows another writer to finish during ordinary contention (keep %s)", async (keepSuperseded) => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    const first = startWriter(seatDir, 1, keepSuperseded, true);
    try {
      await first.reached("archiving");
      const second = startWriter(seatDir, 2, keepSuperseded, false);
      try {
        await second.reached("started");
        // Give the second process a chance to contend before releasing the first.
        await new Promise(resolve => setTimeout(resolve, 150));
        writeFileSync(join(seatDir, "continue"), "");
        expect(await first.exit, first.diagnostics()).toEqual([0, null]);
        expect(await second.exit, second.diagnostics()).toEqual([0, null]);
        expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(2));
        expect(history(seatDir)).toEqual((keepSuperseded === 0 ? [0, 1] : [1]).map(content));
      } finally {
        second.child.kill();
        await second.exit;
      }
    } finally {
      first.child.kill();
      await first.exit;
    }
  });

  it.each([0, 1])("can publish after a writer is killed mid-write (keep %s)", async (keepSuperseded) => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    const interrupted = startWriter(seatDir, 99, keepSuperseded, true);
    try {
      await interrupted.reached("archiving");
    } finally {
      interrupted.child.kill("SIGKILL");
      await interrupted.exit;
    }
    expect(await interrupted.exit).toEqual([null, "SIGKILL"]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(0));
    await writeSeatRecap({ seatDir, content: content(1), keepSuperseded });
    await writeSeatRecap({ seatDir, content: content(2), keepSuperseded });
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(2));
    expect(history(seatDir)).toEqual((keepSuperseded === 0 ? [0, 1] : [1]).map(content));
  });

  it("waits past the previous five-second limit for a live rebuild snapshot without blocking timers", async () => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    await writeSeatRecap({ seatDir, content: content(1) });
    const snapshot = startSnapshot(seatDir);
    let finished = false;
    let ticksWhileWaiting = 0;
    let observedPastFiveSeconds = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let release: NodeJS.Timeout | undefined;
    try {
      await snapshot.reached("copying");
      const copied = snapshot.reached(content(0));
      const write = Promise.resolve()
        .then(() => writeSeatRecap({ seatDir, content: content(2), keepSuperseded: 0 }))
        .finally(() => { finished = true; });
      heartbeat = setInterval(() => { if (!finished) ticksWhileWaiting++; }, 25);
      release = setTimeout(() => {
        observedPastFiveSeconds = !finished;
        writeFileSync(join(seatDir, "continue"), "");
      }, 5300);
      await Promise.all([expect(write).resolves.toMatchObject({ superseded: 2 }), copied]);
      // With SQLite's synchronous five-second wait enabled, fewer than 25 ticks
      // fit in what's left of this 5.3 s hold. Leave headroom for host scheduling.
      expect(ticksWhileWaiting).toBeGreaterThan(25);
      expect(observedPastFiveSeconds).toBe(true);
      expect(await snapshot.exit, snapshot.diagnostics()).toEqual([0, null]);
      expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(2));
      expect(history(seatDir)).toEqual([0, 1].map(content));
    } finally {
      clearInterval(heartbeat);
      clearTimeout(release);
      snapshot.child.kill();
      await snapshot.exit;
    }
  });

  it.each([0, 1])("publishes after an expired reservation wait and defers history (keep=%s)", async (keepSuperseded) => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) await writeSeatRecap({ seatDir, content: content(n) });
    const holder = new Database(join(seatDir, ".recap-write.sqlite"), { fileMustExist: true });
    holder.pragma("journal_mode = MEMORY");
    holder.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(started).mockReturnValue(started + 31_000);
    const release = setTimeout(() => holder.close(), 150);
    try {
      await expect(writeSeatRecap({ seatDir, content: content(3), keepSuperseded })).resolves.toMatchObject({
        superseded: 3, warnings: [expect.stringMatching(/history cleanup deferred/i)],
      });
      expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(3));
      // Preserve the previous current bytes, and skip pruning even at keep=1.
      expect(history(seatDir)).toEqual([0, 1, 2].map(content));
      // The original holder still owns the very same reservation.
      const contender = new Database(join(seatDir, ".recap-write.sqlite"), { timeout: 0 });
      try { expect(() => contender.exec("BEGIN IMMEDIATE")).toThrow(/locked/); }
      finally { contender.close(); }
    } finally {
      clock.mockRestore();
      clearTimeout(release);
      if (holder.open) holder.close();
    }
  });

  it("reports a non-busy SQLite failure without retrying or changing the recap", async () => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    const failure = Object.assign(new Error("reservation I/O failure"), { code: "SQLITE_IOERR" });
    const exec = vi.spyOn(Database.prototype, "exec").mockImplementationOnce(() => { throw failure; });
    try {
      await expect(writeSeatRecap({ seatDir, content: content(1) })).rejects.toBe(failure);
      expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(0));
      expect(history(seatDir)).toEqual([]);
    } finally {
      exec.mockRestore();
    }
  });

  it.each(["symlink", "hard link", "non-empty file", "directory", "journal sidecar"] as const)(
    "refuses a reservation with a planted %s before writing the recap",
    async (kind) => {
      const seatDir = fixture();
      const external = join(fixture(), "outside");
      writeFileSync(external, "");
      const lock = join(seatDir, ".recap-write.sqlite");
      if (kind === "symlink") symlinkSync(external, lock);
      else if (kind === "hard link") linkSync(external, lock);
      else if (kind === "non-empty file") writeFileSync(lock, "unexpected contents");
      else if (kind === "directory") mkdirSync(lock);
      else symlinkSync(external, lock + "-journal");
      await expect(writeSeatRecap({ seatDir, content: content(1) })).rejects.toThrow(
        kind === "journal sidecar" ? /unexpected recap reservation sidecar/ : /empty regular file with one link/,
      );
      expect(readdirSync(seatDir)).not.toContain("RECAP.md");
      expect(readFileSync(external, "utf8")).toBe("");
      if (kind === "non-empty file") expect(readFileSync(lock, "utf8")).toBe("unexpected contents");
    },
  );

  it.skipIf(process.platform === "win32")("refuses an empty socket in place of a reservation file", async () => {
    const seatDir = fixture();
    const server = createServer();
    // A relative path keeps the socket address below the Unix length limit.
    const socket = relative(process.cwd(), join(seatDir, ".recap-write.sqlite"));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    try {
      await expect(writeSeatRecap({ seatDir, content: content(1) })).rejects.toThrow(/empty regular file with one link/);
      expect(readdirSync(seatDir)).not.toContain("RECAP.md");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("refuses a rebuild snapshot root that points outside the seat", async () => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    await writeSeatRecap({ seatDir, content: content(1) });
    const external = fixture();
    symlinkSync(external, join(seatDir, ".recap-rebuilds"));
    await expect(snapshotRecapHistory(seatDir, "reader")).rejects.toThrow(/not a real directory/);
    expect(readdirSync(external)).toEqual([]);
    expect(history(seatDir)).toEqual([content(0)]);
  });

  it("refuses a generation that would write beside the snapshot root", async () => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0) });
    await writeSeatRecap({ seatDir, content: content(1) });
    await expect(snapshotRecapHistory(seatDir, "../outside")).rejects.toThrow(/invalid recap snapshot generation/);
    expect(readdirSync(seatDir)).not.toContain("outside");
    expect(history(seatDir)).toEqual([content(0)]);
  });

  it("discards a partial snapshot if a later archive cannot be copied", async () => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) await writeSeatRecap({ seatDir, content: content(n), now: () => n });
    const snapshotRoot = join(seatDir, ".recap-rebuilds");
    fault.failCopyTo = join(snapshotRoot, "reader", "recap-superseded", "RECAP-000000000000002.md");
    await expect(snapshotRecapHistory(seatDir, "reader")).rejects.toThrow("snapshot copy failed");
    expect(readdirSync(snapshotRoot)).toEqual([]);
    expect(history(seatDir)).toEqual([content(0), content(1)]);
    fault.failCopyTo = "";
    const retry = await snapshotRecapHistory(seatDir, "reader");
    expect(retry.map(entry => readFileSync(entry.path, "utf8"))).toEqual([content(0), content(1)]);
  });

  it.each([undefined, 0])("keeps the entire chain when the limit is %s", async (keepSuperseded) => {
    const seatDir = fixture();
    for (let n = 0; n < 5; n++) await writeSeatRecap({ seatDir, content: content(n), keepSuperseded, now: () => n });
    expect(history(seatDir)).toEqual([0, 1, 2, 3].map(content));
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(4));
  });

  it("keeps the newest N predecessors, excludes the current, and briefs only retained history", async () => {
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    for (let n = 0; n < 5; n++) await writeSeatRecap({ seatDir, content: content(n), keepSuperseded: 2, now: () => n });
    expect(history(seatDir)).toEqual([content(2), content(3)]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(4));
    const chain = await buildRebuildPrimingChain("s@r", { topologyRoot, openrigHome: topologyRoot });
    expect("artifacts" in chain && chain.artifacts.filter(a => a.optional).map(a => readFileSync(a.address, "utf8"))).toEqual([content(3), content(2)]);
  });

  it("never reuses a pruned path across same-timestamp writes or a backwards clock", async () => {
    const seatDir = fixture();
    const issued = new Map<string, string>();
    for (let n = 0; n < 8; n++) {
      await writeSeatRecap({ seatDir, content: content(n), keepSuperseded: 1, now: () => n < 5 ? 100 : 90 });
      for (const entry of listRecapChain(seatDir)) {
        const bytes = readFileSync(entry.path, "utf8");
        if (issued.has(entry.path)) expect(bytes).toBe(issued.get(entry.path));
        else issued.set(entry.path, bytes);
      }
      if (n > 0) expect(history(seatDir)).toEqual([content(n - 1)]);
    }
    expect(issued.size).toBe(7);
  });

  it("preserves legacy ordering and identity when retention is enabled then disabled", async () => {
    const seatDir = fixture();
    const dir = join(seatDir, "recap-superseded");
    mkdirSync(dir);
    writeFileSync(join(seatDir, "RECAP.md"), content(2));
    writeFileSync(join(dir, "RECAP-1000.md"), content(0));
    writeFileSync(join(dir, "RECAP-1000-9.md"), content(1));
    await writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1, now: () => 1000 });
    expect(history(seatDir)).toEqual([content(2)]);
    await writeSeatRecap({ seatDir, content: content(4), keepSuperseded: 0, now: () => 1000 });
    expect(history(seatDir)).toEqual([content(2), content(3)]);
  });

  it("does not turn post-publication cleanup EACCES into a failed or repeated write", async () => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) await writeSeatRecap({ seatDir, content: content(n) });
    fault.unlink = true;
    const result = await writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1 });
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(3));
    expect(history(seatDir)).toEqual([0, 1, 2].map(content));
    expect(result.warnings.join(" ")).toMatch(/cleanup denied/);
  });

  it("never prunes when publication fails", async () => {
    const seatDir = fixture();
    for (let n = 0; n < 3; n++) await writeSeatRecap({ seatDir, content: content(n) });
    fault.publish = true;
    await expect(writeSeatRecap({ seatDir, content: content(3), keepSuperseded: 1 })).rejects.toThrow("publication failed");
    expect(history(seatDir)).toEqual([content(0), content(1)]);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf8")).toBe(content(2));
  });

  it("keeps unknown files, directories and links, and explains ineligible archives", async () => {
    const seatDir = fixture();
    const dir = join(seatDir, "recap-superseded");
    mkdirSync(dir);
    const outside = join(fixture(), "outside.md");
    writeFileSync(outside, "untouched");
    writeFileSync(join(dir, "notes.md"), "not an archive");
    symlinkSync(outside, join(dir, "RECAP-1.md"));
    mkdirSync(join(dir, "RECAP-2.md"));
    writeFileSync(join(seatDir, "RECAP.md"), content(0));
    await writeSeatRecap({ seatDir, content: content(1), now: () => 3 });
    const result = await writeSeatRecap({ seatDir, content: content(2), keepSuperseded: 1, now: () => 4 });
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(["notes.md", "RECAP-1.md", "RECAP-2.md"]));
    expect(result.warnings.join(" ")).toMatch(/eligible|regular|link/i);
  });

  it("keeps the newest eligible recap even if an ineligible path sorts above it", async () => {
    const seatDir = fixture();
    await writeSeatRecap({ seatDir, content: content(0), now: () => 1 });
    await writeSeatRecap({ seatDir, content: content(1), now: () => 2 });
    const chain = join(seatDir, "recap-superseded");
    const ineligible = join(chain, "RECAP-3.md");
    mkdirSync(ineligible);
    // With the new archive and protected unknown, the two requested eligible archives must still be present.
    const result = await writeSeatRecap({ seatDir, content: content(2), now: () => 3, keepSuperseded: 2 });
    expect(readdirSync(chain)).toHaveLength(3);
    expect(result.warnings.join(" ")).toContain(ineligible);
  });

  it("applies the normal setting at the shared topology-addressed store", async () => {
    const topologyRoot = fixture();
    mkdirSync(join(topologyRoot, "rigs", "r"), { recursive: true });
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    for (let n = 0; n < 4; n++) await writeSeatRecapAt({ topologyRoot, rig: "r", seat: "s", content: content(n) });
    expect(history(join(topologyRoot, "rigs", "r", "seats", "s"))).toEqual([content(2)]);
  });

  it("gives each rebuild the history it selected while allowing live retention", async () => {
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    for (let n = 0; n < 4; n++) await writeSeatRecap({ seatDir, content: content(n), now: () => n });
    const opts = { topologyRoot, openrigHome: topologyRoot };
    const first = await buildRebuildPrimingChain("s@r", opts, "reader-one");
    await writeSeatRecap({ seatDir, content: content(4), keepSuperseded: 1 });
    const second = await buildRebuildPrimingChain("s@r", opts, "reader-two");
    await writeSeatRecap({ seatDir, content: content(5), keepSuperseded: 1 });
    if (!("artifacts" in first)) throw new Error(first.emptyReason);
    if (!("artifacts" in second)) throw new Error(second.emptyReason);
    const readSelected = (artifacts: typeof first.artifacts) => artifacts.filter(a => a.optional).map(a => readFileSync(a.address, "utf8"));
    expect(readSelected(first.artifacts)).toEqual([2, 1, 0].map(content));
    expect(readSelected(second.artifacts)).toEqual([content(3)]);
    // reader-two has received its paths but has not opened them again yet.
    // Physical replacement proved reader-one ended; no such proof exists for two.
    expect(retireRebuildRecapHistory(seatDir, "reader-one")).toEqual([]);
    expect(readdirSync(join(seatDir, ".recap-rebuilds"))).toEqual(["reader-two"]);
    expect(readSelected(second.artifacts)).toEqual([content(3)]);
    expect(history(seatDir)).toEqual([content(4)]);
  });

  it("snapshots regular archive files without including links", async () => {
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    const topologyRoot = fixture();
    const seatDir = join(topologyRoot, "rigs", "r", "seats", "s");
    mkdirSync(seatDir, { recursive: true });
    await writeSeatRecap({ seatDir, content: content(0) });
    await writeSeatRecap({ seatDir, content: content(1) });
    const outside = join(topologyRoot, "outside.md");
    writeFileSync(outside, "outside the archive");
    linkSync(outside, join(seatDir, "recap-superseded", "RECAP-1.md"));
    symlinkSync(outside, join(seatDir, "recap-superseded", "RECAP-2.md"));

    const result = await buildRebuildPrimingChain("s@r", { topologyRoot, openrigHome: topologyRoot }, "reader");
    if (!("artifacts" in result)) throw new Error(result.emptyReason);
    const briefed = result.artifacts.filter(artifact => artifact.optional);
    expect(briefed.map(artifact => readFileSync(artifact.address, "utf8"))).toEqual([content(0)]);
  });

  it("uses the same normal setting, defaults and validation on CLI and daemon", () => {
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", undefined);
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
