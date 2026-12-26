import { describe, expect, it } from "vitest";
import { arrangeSessions, type NativeSwitch } from "../src/adapters/psmux-switch.js";

const canonical = "worker@demo", staging = "openrig-switch-" + "a".repeat(26);
const address = (name: string, pane: string) => "psmux:" + Buffer.from(name).toString("base64url") + ":" + pane;
const pair: NativeSwitch = { canonical, staging, node: "test", oldGeneration: "first", nextGeneration: "second",
  oldPane: address(canonical, "%1"), nextPane: address(staging, "%1") };

function fixture() {
  const entries = new Map([[canonical, { gen: "first", id: 1 }], [staging, { gen: "second", id: 2 }]]);
  const flags = { fail: 0, count: 0, attached: 0, wrong: false, badPid: false };
  const io = {
    check() {}, address,
    exists: async (name: string) => entries.has(name),
    env: async (name: string, key: string) => key === "OPENRIG_NODE_ID" ? (flags.wrong ? "other" : "test") : entries.get(name)!.gen,
    run: async (args: string[]) => {
      const name = args[1]!.slice(1);
      const entry = entries.get(name)!;
      if (args[2] === "display-message") {
        return [name, "$" + entry.id, 100 + entry.id, 11, "%1", flags.badPid && flags.count ? 999 : 300 + entry.id,
          flags.attached, 1, 1].join("|");
      }
      expect(args[2]).toBe("if-shell");
      expect(args[4]).toContain("#{==:#{session_name}," + name + "}");
      expect(args[4]).toContain("#{==:#{pid}," + (100 + entry.id) + "}");
      expect(args[4]).toContain("#{==:#{session_attached},0}");
      const dest = args[5]!.split(" ")[1]!;
      if (entries.has(dest)) throw new Error("occupied");
      entries.set(dest, entry);
      entries.delete(name);
      if (++flags.count === flags.fail) throw new Error("reply lost");
      return "";
    },
  };
  return { entries, io, flags };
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
    await expect(arrangeSessions(pair, "commit", io)).rejects.toThrow("reply lost");
    await arrangeSessions(pair, "rollback", io);
    await arrangeSessions(pair, "rollback", io);
    expect(entries.get(canonical)!.gen).toBe("first");
    expect(entries.get(staging)!.gen).toBe("second");
    expect(entries.size).toBe(2);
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
    const { entries, io, flags } = fixture();
    if (fault === "attached") flags.attached = 1;
    if (fault === "generation") entries.get(staging)!.gen = "stranger";
    if (fault === "node") flags.wrong = true;
    if (fault === "temporary") entries.set(staging + "-hold", { gen: "third", id: 3 });
    if (fault === "guard") io.check = () => { throw new Error("lost lease"); };
    await expect(arrangeSessions(fault === "pane" ? { ...pair, oldPane: pair.nextPane } : pair, "commit", io)).rejects.toThrow();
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
