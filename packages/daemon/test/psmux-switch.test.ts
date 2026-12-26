import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arrangeSessions, awaitPendingRenames, dropLeakedHolds, releaseHolds, switchHomeNames, type NativeSwitch } from "../src/adapters/psmux-switch.js";

// The switch deletes psmux's server claims with node's unlink and its folders with rmdir; some tests have something
// hold one open.
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink), rmdir: vi.fn(actual.rmdir), readdir: vi.fn(actual.readdir), stat: vi.fn(actual.stat) };
});
const busy = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

const canonical = "worker@demo", staging = "openrig-switch-" + "a".repeat(26);
const address = (name: string, pane: string) => "psmux:" + Buffer.from(name).toString("base64url") + ":" + pane;
const pair: NativeSwitch = { canonical, staging, node: "test", oldGeneration: "first", nextGeneration: "second",
  oldPane: address(canonical, "%1"), nextPane: address(staging, "%1") };
const born = "133000000000000000";
/** This exchange's owner file in a held server's folder: its staging name, then this OpenRig home's id. */
const own = staging + ".home-a";
/** The predecessor's server is process 101, the successor's 102. Held, each claim is a folder with owner files. */
const bothHeld = { "101": { [own]: "101:" + born }, "102": { [own]: "102:" + born } };
const bothClaimed = { "101": "101:" + born, "102": "102:" + born };

const registries: string[] = [];
afterEach(() => { for (const dir of registries.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(seat = canonical) {
  const entries = new Map([[seat, { gen: "first", id: 1 }], [staging, { gen: "second", id: 2 }]]);
  // psmux's data folder: per session, <namespace>__<session>.pid names its server and .port its port, and
  // servers\<pid> claims the server for this folder (psmux writes it at start and again every 5 s).
  const registry = mkdtempSync(join(tmpdir(), "openrig-psmux-registry-"));
  registries.push(registry);
  const servers = join(registry, "servers");
  mkdirSync(servers);
  const file = (name: string, extension: string) => join(registry, `test__${name}.${extension}`);
  type Markers = Record<string, string | Record<string, string>>;
  const flags = { fail: 0, late: 0, deferred: 0, count: 0, attached: 0, attachedTo: "", wrong: false, badPid: false, refuse: 0,
    landing: undefined as (() => void) | undefined, onRename: undefined as ((count: number) => void) | undefined,
    gaps: [] as Markers[], readHeld: [] as Markers[], settled: [] as Markers[] };
  const publish = (name: string, id: number) => {
    writeFileSync(file(name, "pid"), `${100 + id}:${born}`);
    writeFileSync(file(name, "port"), String(5000 + id));
  };
  const claim = (pid: number) => { try { writeFileSync(join(servers, String(pid)), `${pid}:${born}`); } catch { /* a folder is in the way */ } };
  for (const [name, entry] of entries) { publish(name, entry.id); claim(100 + entry.id); }
  /** What psmux's reaper reads in servers\: a claim's body, or a folder it can't read as one (shown with its files). */
  const markers = (): Markers => Object.fromEntries(readdirSync(servers).map(name => {
    const at = join(servers, name);
    return [name, statSync(at).isDirectory()
      ? Object.fromEntries(readdirSync(at).map(owner => [owner, readFileSync(join(at, owner), "utf8")]))
      : readFileSync(at, "utf8")];
  }));
  const io = {
    registry: registry as string | null, owners: ["home-a"] as readonly string[], check() {}, address,
    settle: async () => { flags.settled.push(markers()); flags.landing?.(); flags.landing = undefined; },
    exists: async (name: string) => {
      if (flags.count) flags.readHeld.push(markers());
      return entries.has(name);
    },
    env: async (name: string, key: string) => key === "OPENRIG_NODE_ID" ? (flags.wrong ? "other" : "test") : entries.get(name)!.gen,
    run: async (args: string[]) => {
      const name = args[1]!.slice(1);
      const entry = entries.get(name)!;
      if (args[2] === "display-message") {
        return [name, "$" + entry.id, 100 + entry.id, 11, "%1", flags.badPid && flags.count ? 999 : 300 + entry.id,
          flags.attachedTo === name ? 1 : flags.attached, 1, 1].join("|");
      }
      expect(args[2]).toBe("if-shell");
      expect(args[4]).toContain("#{==:#{session_name}," + name + "}");
      expect(args[4]).toContain("#{==:#{pid}," + (100 + entry.id) + "}");
      expect(args[4]).toContain("#{==:#{session_attached},0}");
      if (++flags.count === flags.refuse) return "switch-refused";
      const dest = args[5]!.split(" ")[1]!;
      if (entries.has(dest)) throw new Error("occupied");
      const land = () => {
        // psmux deletes the old .port before it writes the new one. In that gap its reaper kills a server older than
        // 10 s that servers\ claims, and the server may rewrite its claim at any moment.
        rmSync(file(name, "port"), { force: true });
        rmSync(file(name, "pid"), { force: true });
        claim(100 + entry.id);
        flags.gaps.push(markers());
        publish(dest, entry.id);
        entries.set(dest, entry);
        entries.delete(name);
      };
      // psmux answered this rename before making it, and the reply was lost: it lands during the next wait.
      if (flags.count === flags.late) { flags.landing = land; throw new Error("reply lost"); }
      // psmux answered this rename before making it: it lands during the next wait.
      if (flags.count === flags.deferred) { flags.landing = land; return ""; }
      land();
      flags.onRename?.(flags.count);
      if (flags.count === flags.fail) throw new Error("reply lost");
      return "";
    },
  };
  return { entries, io, flags, markers, registry, file };
}

describe("Windows session exchange", () => {
  it("distinguishes two %1 panes by generation and can roll back after a rejected commit", async () => {
    const { entries, io } = fixture();
    const moved = await arrangeSessions(pair, "commit", io);
    expect(moved).toEqual({ current: pair.oldPane, retiring: pair.nextPane });
    expect(entries.get(canonical)!.gen).toBe("second");
    await arrangeSessions(pair, "rollback", io);
    expect(entries.get(canonical)!.gen).toBe("first");
    expect(entries.get(staging)!.gen).toBe("second");
  });
  it.each([1, 2, 3])("recovers after losing reply %i without a second exchange", async fail => {
    const { entries, io, flags } = fixture();
    flags.fail = fail;
    const commit = arrangeSessions(pair, "commit", io);
    await expect(commit).rejects.toThrow("reply lost");
    // The caller must undo it: a rename was sent.
    await expect(commit).rejects.toMatchObject({ renamed: true });
    await arrangeSessions(pair, "rollback", io);
    await arrangeSessions(pair, "rollback", io);
    expect(entries.get(canonical)!.gen).toBe("first");
    expect(entries.get(staging)!.gen).toBe("second");
    expect(entries.size).toBe(2);
  });
  it("reads again after its wait, and undoes a rename psmux answered before making it that landed meanwhile", async () => {
    const { entries, io, flags } = fixture();
    flags.late = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    // Not landed yet: the rollback finds the original order first.
    expect(entries.get(canonical)!.gen).toBe("first");
    expect(await arrangeSessions(pair, "rollback", io)).toEqual({ current: pair.oldPane, retiring: pair.nextPane });
    expect(entries.get(canonical)?.gen).toBe("first");
    expect(entries.get(staging)?.gen).toBe("second");
    expect(entries.size).toBe(2);
  });
  it("puts the predecessor back when the successor exited after the last rename", async () => {
    const { entries, io } = fixture();
    await arrangeSessions(pair, "commit", io);
    entries.delete(canonical);
    expect(await arrangeSessions(pair, "rollback", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect([...entries.keys()]).toEqual([canonical]);
    expect(entries.get(canonical)!.gen).toBe("first");
  });
  it("accepts the predecessor alone when the successor exits during the rollback's wait", async () => {
    const { entries, io, flags } = fixture();
    await arrangeSessions(pair, "commit", io);
    flags.landing = () => { entries.delete(staging); };
    expect(await arrangeSessions(pair, "rollback", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect([...entries.keys()]).toEqual([canonical]);
    expect(entries.get(canonical)!.gen).toBe("first");
  });
  it("commits with the successor alone when the predecessor exits during the commit's wait", async () => {
    const { entries, io, flags, markers } = fixture();
    flags.landing = () => { entries.delete(staging); };
    expect(await arrangeSessions(pair, "commit", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect([...entries.keys()]).toEqual([canonical]);
    expect(entries.get(canonical)!.gen).toBe("second");
    expect(markers()).toEqual({});
  });
  it.each([2, 3])("commits with the successor alone when the predecessor exits just after rename %i", async n => {
    const { entries, io, flags } = fixture();
    // After rename 2 the predecessor is parked; after rename 3 it is under the staging name.
    flags.onRename = count => { if (count === n) entries.delete(n === 2 ? staging + "-hold" : staging); };
    expect(await arrangeSessions(pair, "commit", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect([...entries.keys()]).toEqual([canonical]);
    expect(entries.get(canonical)!.gen).toBe("second");
  });
  it("finishes a commit when a client attaches to the seat after the successor took its name", async () => {
    const { entries, io, flags } = fixture();
    flags.onRename = count => { if (count === 2) flags.attachedTo = canonical; };
    expect(await arrangeSessions(pair, "commit", io)).toEqual({ current: pair.oldPane, retiring: pair.nextPane });
    expect(entries.get(canonical)!.gen).toBe("second");
  });
  it("releases its own holds when another server's folder can't be read", async () => {
    const { io, markers, registry } = fixture();
    const other = join(registry, "servers", "999"), owner = "openrig-switch-" + "z".repeat(26) + ".home-b";
    mkdirSync(other);
    writeFileSync(join(other, owner), "999:" + born);
    const real = vi.mocked(stat).getMockImplementation()!;
    vi.mocked(stat).mockImplementation((path, options) => String(path).startsWith(other)
      ? Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" })) : real(path, options));
    try { await arrangeSessions(pair, "commit", io); } finally { vi.mocked(stat).mockImplementation(real); }
    expect(markers()).toEqual({ "999": { [owner]: "999:" + born } });
  });
  it("checks every session a commit renames before its first rename", async () => {
    const { io, flags, markers } = fixture();
    flags.attachedTo = staging;
    const commit = arrangeSessions(pair, "commit", io);
    await expect(commit).rejects.toMatchObject({ renamed: false, message: expect.stringContaining(staging) });
    expect(flags.count).toBe(0);
    expect(markers()).toEqual(bothClaimed);
  });
  it("releases its holds, after a wait, when psmux refuses its first rename", async () => {
    const { io, flags, markers } = fixture();
    flags.refuse = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toMatchObject({ renamed: false });
    expect(flags.settled).toEqual([bothHeld]);
    expect(markers()).toEqual({});
  });
  it("waits before accepting the original order when it can't read which servers it holds", async () => {
    const { io, flags } = fixture();
    vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
    expect(await arrangeSessions(pair, "rollback", io)).toEqual({ current: pair.oldPane, retiring: pair.nextPane });
    expect(flags.settled).toHaveLength(1);
  });
  it.each(["rollback", "finish"] as const)("accepts an attached seat when its %s has nothing to rename", async direction => {
    const { io, flags } = fixture();
    if (direction === "finish") await arrangeSessions(pair, "commit", io);
    const renames = flags.count;
    flags.attached = 1;
    expect(await arrangeSessions(pair, direction, io)).toEqual({ current: pair.oldPane, retiring: pair.nextPane });
    expect(flags.count).toBe(renames);
  });
  it("finishes forward after commit, including a predecessor already retired", async () => {
    const { entries, io } = fixture();
    await arrangeSessions(pair, "commit", io);
    await arrangeSessions(pair, "finish", io);
    entries.delete(staging);
    expect(await arrangeSessions(pair, "finish", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect(entries.get(canonical)!.gen).toBe("second");
  });
  it.each(["attached", "generation", "node", "temporary", "pane", "guard"])("refuses %s before renaming", async fault => {
    const { entries, io, flags, markers } = fixture();
    if (fault === "attached") flags.attached = 1;
    if (fault === "generation") entries.get(staging)!.gen = "stranger";
    if (fault === "node") flags.wrong = true;
    if (fault === "temporary") entries.set(staging + "-hold", { gen: "third", id: 3 });
    if (fault === "guard") io.check = () => { throw new Error("lost lease"); };
    const commit = arrangeSessions(fault === "pane" ? { ...pair, oldPane: pair.nextPane } : pair, "commit", io);
    // Nothing was renamed, so the caller has nothing to undo.
    await expect(commit).rejects.toMatchObject({ renamed: false });
    expect(flags.count).toBe(0);
    expect(markers()).toEqual(bothClaimed);
  });
  it("releases a settled pair's holds on every server it holds, and no other home's", async () => {
    const { markers, registry } = fixture();
    const servers = join(registry, "servers"), mine = staging + ".home-a", theirs = staging + ".home-b";
    for (const pid of ["101", "102"]) {
      rmSync(join(servers, pid));
      mkdirSync(join(servers, pid));
      writeFileSync(join(servers, pid, mine), pid + ":" + born);
    }
    writeFileSync(join(servers, "102", theirs), "102:" + born);
    await releaseHolds(registry, staging, ["home-a"]);
    expect(markers()).toEqual({ "102": { [theirs]: "102:" + born } });
  });
  it("releases every hold it can, counting one already gone as released", async () => {
    const { markers, registry } = fixture();
    const servers = join(registry, "servers"), mine = staging + ".home-a";
    for (const pid of ["101", "102"]) {
      rmSync(join(servers, pid));
      mkdirSync(join(servers, pid));
    }
    // 101 can't be read, so it may hold this pair; it holds only another home's file.
    writeFileSync(join(servers, "101", "other.home-c"), "101:" + born);
    writeFileSync(join(servers, "102", mine), "102:" + born);
    const real = vi.mocked(stat).getMockImplementation()!;
    vi.mocked(stat).mockImplementation((path, options) => String(path).startsWith(join(servers, "101"))
      ? Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" })) : real(path, options));
    try { await releaseHolds(registry, staging, ["home-a"]); } finally { vi.mocked(stat).mockImplementation(real); }
    expect(markers()).toEqual({ "101": { "other.home-c": "101:" + born } });
  });
  it("waits for a late rename while the pair holds a server or can't tell, and releases nothing it can't list", async () => {
    const { registry } = fixture();
    const settle = vi.fn(async () => {});
    await awaitPendingRenames(registry, staging, ["home-a"], settle);
    expect(settle).not.toHaveBeenCalled();
    const folder = join(registry, "servers", "101");
    rmSync(folder);
    mkdirSync(folder);
    writeFileSync(join(folder, staging + ".home-a"), "101:" + born);
    await awaitPendingRenames(registry, staging, ["home-a"], settle);
    expect(settle).toHaveBeenCalledTimes(1);
    rmSync(join(registry, "servers"), { recursive: true });
    writeFileSync(join(registry, "servers"), "");
    await awaitPendingRenames(registry, staging, ["home-a"], settle);
    expect(settle).toHaveBeenCalledTimes(2);
    await expect(releaseHolds(registry, staging, ["home-a"])).rejects.toThrow("servers");
  });
  it("refuses before renaming when psmux's data folder isn't known", async () => {
    const { io, flags } = fixture();
    io.registry = null;
    const commit = arrangeSessions(pair, "commit", io);
    await expect(commit).rejects.toThrow("psmux's data folder");
    await expect(commit).rejects.toMatchObject({ renamed: false });
    expect(flags.count).toBe(0);
  });
  // A seat is bound to a legacy flat-rig name or a kept, adopted one as well as to member@rig (session-name.ts).
  it.each(["r00-demo-worker", "build-box", "dev.impl@demo", "_dev@demo"])("exchanges a seat whose session is named %s", async seat => {
    const { entries, io } = fixture(seat);
    const named = { ...pair, canonical: seat, oldPane: address(seat, "%1") };
    expect(await arrangeSessions(named, "commit", io)).toEqual({ current: named.oldPane, retiring: pair.nextPane });
    expect(entries.get(seat)!.gen).toBe("second");
    await arrangeSessions(named, "rollback", io);
    expect(entries.get(seat)!.gen).toBe("first");
  });
  // The seat's name goes into psmux's command line and its formats as it is.
  it.each(["my seat", "a;b", "-lead", "x'y", "a|b", "a}b", "#{pid}", "dev.impl@demo.", "con.impl@demo", "openrig-native-v1-dev@demo"])("refuses before renaming a seat named %j", async seat => {
    const { io, flags } = fixture();
    const commit = arrangeSessions({ ...pair, canonical: seat, oldPane: address(seat, "%1") }, "commit", io);
    await expect(commit).rejects.toMatchObject({ renamed: false, message: expect.stringMatching(/Unrecognized native switch names/) });
    expect(flags.count).toBe(0);
  });
  it("recovers the parked predecessor if the successor exited after confirmation", async () => {
    const { entries, io, flags } = fixture();
    flags.fail = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    entries.delete(staging);
    await expect(arrangeSessions(pair, "finish", io)).rejects.toThrow("Cannot reconcile");
    expect(await arrangeSessions(pair, "rollback", io)).toEqual({ current: pair.oldPane, retiring: null });
    expect(entries.size).toBe(1);
    expect(entries.get(canonical)!.gen).toBe("first");
  });
  it("stops on a PID change after parking", async () => {
    const { io, flags } = fixture();
    flags.badPid = true;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("server or pane changed");
    expect(flags.count).toBe(1);
  });
});


describe("psmux reaping during the exchange", () => {
  it("puts a folder with this exchange's owner file in place of each claim before the first rename, and after the final read and a wait removes it, writing no claim back", async () => {
    const { io, flags, markers } = fixture();
    await arrangeSessions(pair, "commit", io);
    expect(flags.gaps).toEqual(Array(3).fill(bothHeld));
    // Three reads after each rename, and three more after the wait: all held.
    expect(flags.readHeld).toEqual(Array(12).fill(bothHeld));
    expect(flags.settled).toEqual([bothHeld]);
    // Each server writes its own claim again within 5 s of its folder going.
    expect(markers()).toEqual({});
    await arrangeSessions(pair, "rollback", io);
    expect(flags.gaps).toEqual(Array(6).fill(bothHeld));
    expect(markers()).toEqual({});
  });
  it("adds its owner file to a folder another exchange holds, and leaves that hold in place when it releases its own", async () => {
    const { io, flags, markers, registry } = fixture();
    const other = "openrig-switch-" + "z".repeat(26) + ".home-b";
    rmSync(join(registry, "servers", "101"));
    mkdirSync(join(registry, "servers", "101"));
    writeFileSync(join(registry, "servers", "101", other), "101:" + born);
    await arrangeSessions(pair, "commit", io);
    expect(flags.gaps).toEqual(Array(3).fill({ ...bothHeld, "101": { ...bothHeld["101"], [other]: "101:" + born } }));
    expect(markers()).toEqual({ "101": { [other]: "101:" + born } });
  });
  it.each([[1, "rollback"], [3, "finish"]] as const)(
    "keeps both holds after reply %i is lost, until a %s of the same pair finds a final order and waits first", async (fail, next) => {
      const { io, flags, markers } = fixture();
      flags.fail = fail;
      await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
      expect(markers()).toEqual(bothHeld);
      flags.settled.splice(0);
      const renames = flags.count;
      await arrangeSessions(pair, next, io);
      // A finish finds the order it wants and renames nothing, but a rename psmux queued may still be landing.
      expect(flags.count - renames).toBe(next === "finish" ? 0 : 1);
      expect(flags.settled).toEqual([bothHeld]);
      expect(markers()).toEqual({});
    });
  it("keeps both holds when its lease fails after the wait, before the order is read again", async () => {
    const { io, flags, markers } = fixture();
    // A rename may land during the wait, so only a read after it can prove the order final.
    io.check = () => { if (flags.settled.length) throw new Error("lost lease"); };
    await expect(arrangeSessions(pair, "commit", io)).rejects.toMatchObject({ message: "lost lease", renamed: true });
    expect(flags.settled).toEqual([bothHeld]);
    expect(markers()).toEqual(bothHeld);
  });
  it("keeps both holds when a rename psmux answered lands during the wait before their release", async () => {
    const { io, flags, markers } = fixture();
    flags.deferred = 1;
    // The read after rename 1 still finds the first order, a final one, so the cleanup waits before releasing.
    await expect(arrangeSessions(pair, "commit", io)).rejects.toMatchObject({ renamed: true, message: expect.stringContaining("state ON-") });
    expect(flags.settled).toEqual([bothHeld]);
    // The rename landed during that wait: the pair is mid-exchange, and its recovery needs the holds.
    expect(markers()).toEqual(bothHeld);
  });
  it("records the server from the .pid beside a .port, not one psmux left behind without its .port", async () => {
    const { io, flags, registry } = fixture();
    writeFileSync(join(registry, "test__ended.pid"), "101:134000000000000000");
    await arrangeSessions(pair, "commit", io);
    expect(flags.gaps).toEqual(Array(3).fill(bothHeld));
  });
  it("tries again to remove a held folder something has open", async () => {
    vi.mocked(rmdir).mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
    const { io, markers } = fixture();
    await arrangeSessions(pair, "commit", io);
    expect(markers()).toEqual({});
  });
  it("deletes again a claim the server wrote back before the folder went in", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const { io, flags } = fixture();
    vi.mocked(unlink).mockImplementationOnce(async path => { await actual.unlink(path); writeFileSync(path, "101:" + born); });
    await arrangeSessions(pair, "commit", io);
    expect(flags.gaps).toEqual(Array(3).fill(bothHeld));
  });
  it("tries again to delete a claim something has open", async () => {
    const busy = Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" });
    vi.mocked(unlink).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const { io, flags, markers } = fixture();
    await arrangeSessions(pair, "commit", io);
    expect(flags.gaps).toEqual(Array(3).fill(bothHeld));
    expect(markers()).toEqual({});
  });
  it("refuses before any rename when a claim stays undeletable, and takes back the hold it already placed", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(unlink).mockImplementation(async path => {
      if (String(path).endsWith(join("servers", "102"))) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      return actual.unlink(path);
    });
    try {
      const { io, flags, markers, registry } = fixture();
      await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("EBUSY");
      expect(flags.count).toBe(0);
      expect(vi.mocked(unlink).mock.calls.filter(([path]) => path === join(registry, "servers", "102")).length)
        .toBeGreaterThan(1);
      // As after a release: server 101 writes its claim again within 5 s.
      expect(markers()).toEqual({ "102": "102:" + born });
    } finally {
      vi.mocked(unlink).mockImplementation(actual.unlink);
    }
  });
});

describe("holds a crashed exchange left", () => {
  const leaveIn = (registry: string) => (pid: number, owners: Record<string, string>) => {
    const folder = join(registry, "servers", String(pid));
    mkdirSync(folder);
    for (const [name, body] of Object.entries(owners)) writeFileSync(join(folder, name), body);
  };
  /** A session's .pid and the .port that psmux writes beside it while the session lives. */
  const session = (registry: string, name: string, body: string, port = true) => {
    writeFileSync(join(registry, `test__${name}.pid`), body);
    if (port) writeFileSync(join(registry, `test__${name}.port`), "6000");
  };
  // Owner files of this OpenRig home ("home-a") and of another one.
  const a = "openrig-switch-" + "o".repeat(26) + ".home-a", c = "openrig-switch-" + "q".repeat(26) + ".home-a";
  const b = "openrig-switch-" + "p".repeat(26) + ".home-b";
  it("at daemon start drops this home's owner whose server ended or whose process number another server has, and leaves a live one", async () => {
    const { registry, markers } = fixture();
    const leave = leaveIn(registry);
    leave(201, { [a]: "201:" + born }); // its server ended
    leave(202, { [a]: "202:" + born }); // another server now has process 202
    session(registry, "d", "202:134000000000000000");
    leave(203, { [a]: "203:" + born, [c]: "203:134000000000000000" }); // a's server still runs; c's was an earlier one
    session(registry, "e", "203:" + born);
    leave(204, { [a]: "" }); // running; the exchange couldn't read its .pid then, though one names it now
    session(registry, "f", "204:134000000000000000");
    leave(205, {}); // a release stopped between the owner file and the folder
    leave(206, { [a]: "206:" + born }); // running, and no .pid names it now (a rename's gap)
    await dropLeakedHolds(registry, pid => pid !== 201, ["home-a"]);
    expect(markers()).toEqual({ ...bothClaimed, "203": { [a]: "203:" + born }, "204": { [a]: "" }, "206": { [a]: "206:" + born } });
  });
  it("drops another home's owner only once its server ended: that home may be mid-rename, between psmux's .pid writes", async () => {
    const { registry, markers } = fixture();
    const leave = leaveIn(registry);
    leave(207, { [b]: "207:" + born }); // live; the only .pid naming 207 is an earlier server's
    session(registry, "g", "207:134000000000000000");
    leave(208, { [b]: "208:" + born }); // its server ended
    await dropLeakedHolds(registry, pid => pid !== 208, ["home-a"]);
    expect(markers()).toEqual({ ...bothClaimed, "207": { [b]: "207:" + born } });
  });
  it("counts a .pid only beside its .port, as psmux does: one psmux left behind doesn't keep an ended server's hold", async () => {
    const { registry, markers } = fixture();
    leaveIn(registry)(209, { [a]: "209:" + born }); // process 209 is a new server now
    session(registry, "ended", "209:" + born, false);
    session(registry, "h", "209:134000000000000000");
    await dropLeakedHolds(registry, () => true, ["home-a"]);
    expect(markers()).toEqual(bothClaimed);
  });
  it("finds a .pid's .port whatever the case of either name, as Windows does", async () => {
    const { registry, markers } = fixture();
    leaveIn(registry)(210, { [a]: "210:" + born }); // process 210 is a new server now
    writeFileSync(join(registry, "test__Case.pid"), "210:134000000000000000");
    writeFileSync(join(registry, "test__case.PORT"), "6000");
    await dropLeakedHolds(registry, () => true, ["home-a"]);
    expect(markers()).toEqual(bothClaimed);
  });
  it("tries again to remove a folder something has open", async () => {
    const { registry, markers } = fixture();
    leaveIn(registry)(201, { [a]: "201:" + born });
    vi.mocked(rmdir).mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
    await dropLeakedHolds(registry, pid => pid !== 201, ["home-a"]);
    expect(markers()).toEqual(bothClaimed);
  });
});

describe("the names an OpenRig home's holds go under", () => {
  /** A home folder and a junction to it (a directory symlink outside Windows): two spellings of one home. */
  function spellings() {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "openrig-home-")));
    registries.push(base);
    const home = join(base, "home"), alias = join(base, "alias");
    mkdirSync(home);
    symlinkSync(home, alias, "junction");
    return { home, alias };
  }
  /** The name holds had before this one: the home as spelled, resolved and without case. */
  const spelled = (home: string) => createHash("sha256").update(resolve(home).toLowerCase()).digest("hex").slice(0, 16);
  /** The owner files an exchange leaves on both servers under `home`'s name. */
  const heldUnder = (home: string) => {
    const owner = staging + "." + home;
    return { "101": { [owner]: "101:" + born }, "102": { [owner]: "102:" + born } };
  };

  it("names a home by its physical folder, then as spelled while that differs", () => {
    const { home, alias } = spellings();
    expect(switchHomeNames(home)).toEqual([spelled(home)]);
    expect(switchHomeNames(alias)).toEqual([spelled(home), spelled(alias)]);
  });
  it.skipIf(process.platform !== "win32")("names a home the same whatever the case it is spelled in, as Windows finds it", () => {
    const { home } = spellings();
    expect(switchHomeNames(home.toUpperCase())).toEqual([spelled(home)]);
  });
  it.skipIf(process.platform !== "win32")("names a home not made yet after its parent's physical folder, as the server selection does", () => {
    const { home, alias } = spellings();
    expect(switchHomeNames(join(alias, "new"))).toEqual([spelled(join(home, "new")), spelled(join(alias, "new"))]);
  });
  it("finds, waits for and releases an interrupted exchange's holds when the home is next spelled through a junction", async () => {
    const { home, alias } = spellings();
    const { io, flags, markers, registry } = fixture();
    io.owners = switchHomeNames(home);
    flags.fail = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    expect(markers()).toEqual(heldUnder(spelled(home)));
    // The daemon starts again with its home spelled through the junction.
    io.owners = switchHomeNames(alias);
    const settle = vi.fn(async () => {});
    await awaitPendingRenames(registry, staging, io.owners, settle);
    expect(settle).toHaveBeenCalledTimes(1);
    flags.settled.splice(0);
    await arrangeSessions(pair, "rollback", io);
    expect(flags.settled).toEqual([heldUnder(spelled(home))]);
    expect(markers()).toEqual({});
  });
  it("a recovery waits for and releases holds under the home's earlier name, and holds under its current one", async () => {
    const { io, flags, markers, registry } = fixture();
    flags.fail = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    expect(markers()).toEqual(heldUnder("home-a"));
    // Upgraded: "home-a" is now the home's earlier name.
    io.owners = ["home-b", "home-a"];
    const settle = vi.fn(async () => {});
    await awaitPendingRenames(registry, staging, io.owners, settle);
    expect(settle).toHaveBeenCalledTimes(1);
    flags.settled.splice(0);
    await arrangeSessions(pair, "rollback", io);
    // The rollback's rename put this home's current name beside the earlier one, and the wait came after it.
    const both = heldUnder("home-a");
    for (const [pid, owners] of Object.entries(heldUnder("home-b"))) Object.assign(both[pid as "101"], owners);
    expect(flags.settled).toEqual([both]);
    expect(markers()).toEqual({});
  });
  it("a finish that renames nothing waits for and releases holds under the home's earlier name", async () => {
    const { io, flags, markers } = fixture();
    flags.fail = 3;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    expect(markers()).toEqual(heldUnder("home-a"));
    io.owners = ["home-b", "home-a"];
    flags.settled.splice(0);
    const renames = flags.count;
    await arrangeSessions(pair, "finish", io);
    expect(flags.count).toBe(renames);
    expect(flags.settled).toEqual([heldUnder("home-a")]);
    expect(markers()).toEqual({});
  });
  it("a rollback that finds the first order waits under the home's earlier name for a rename still landing, then undoes it", async () => {
    const { entries, io, flags, markers } = fixture();
    // psmux answered the first rename before making it, and its reply was lost: it lands during the next wait.
    flags.late = 1;
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    expect(markers()).toEqual(heldUnder("home-a"));
    io.owners = ["home-b", "home-a"];
    await arrangeSessions(pair, "rollback", io);
    expect(entries.get(canonical)!.gen).toBe("first");
    expect(entries.get(staging)!.gen).toBe("second");
    expect(markers()).toEqual({});
  });
  it("a settled pair's release takes the holds under the home's earlier name too", async () => {
    const { markers, registry } = fixture();
    const servers = join(registry, "servers");
    for (const [pid, owners] of Object.entries(heldUnder("home-a"))) {
      rmSync(join(servers, pid));
      mkdirSync(join(servers, pid));
      for (const [owner, body] of Object.entries(owners)) writeFileSync(join(servers, pid, owner), body);
    }
    writeFileSync(join(servers, "102", "other.home-c"), "102:" + born);
    await releaseHolds(registry, staging, ["home-b", "home-a"]);
    expect(markers()).toEqual({ "102": { "other.home-c": "102:" + born } });
  });
  it("at daemon start counts a hold under the home's earlier name as this home's", async () => {
    const { registry, markers } = fixture();
    const folder = join(registry, "servers", "202");
    mkdirSync(folder);
    writeFileSync(join(folder, staging + ".home-a"), "202:" + born);
    // Process 202 is another server now: a hold of this home's goes, another home's would stay.
    writeFileSync(join(registry, "test__d.pid"), "202:134000000000000000");
    writeFileSync(join(registry, "test__d.port"), "6000");
    await dropLeakedHolds(registry, () => true, ["home-b", "home-a"]);
    expect(markers()).toEqual(bothClaimed);
  });
});
