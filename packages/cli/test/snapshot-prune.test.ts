// #5237: `rig snapshot prune <rig> --keep <n>` shows what it would delete and keep, and deletes only with --apply.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { snapshotCommand } from "../src/commands/snapshot.js";
import type { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

const RIG_ID = "01M5FH6C2XEGA4B56J40RF9Q2G";

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "t.sqlite", startedAt: "2026-10-21T00:00:00Z" }) : null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

const row = (n: number) => ({ id: `snap-${String(n).padStart(3, "0")}`, createdAt: "2026-12-05 00:00:00" });

function answer(applied: boolean, toDelete: number) {
  const gone = Array.from({ length: toDelete }, (_, i) => row(i));
  return {
    rigId: RIG_ID, keep: 1, applied,
    counts: { manual: toDelete + 2, delete: toDelete, retain: 2, deleted: applied ? toDelete : 0 },
    delete: gone,
    retain: [{ ...row(900), reason: "newest" }, { ...row(800), reason: "seat_comeback" }],
  };
}

describe("rig snapshot prune", () => {
  let out: string[];
  let err: string[];
  let post: ReturnType<typeof vi.fn>;
  let rigs: Array<{ id: string; name: string; archivedAt: string | null }>;
  /** Stored snapshots by exact rig id, a removed rig's included; `readHistory` can be replaced to make that read fail. */
  let history: Record<string, unknown[]>;
  let readHistory: (id: string) => Promise<{ status: number; data: unknown }>;
  /** The rig list, archived rigs included; replaced to make that read fail. */
  let readSummary: () => Promise<{ status: number; data: unknown }>;

  beforeEach(() => {
    readSummary = async () => ({ status: 200, data: rigs });
    out = [];
    err = [];
    rigs = [{ id: RIG_ID, name: "solo", archivedAt: null }];
    history = {};
    readHistory = async (id) => ({ status: 200, data: history[id] ?? [] });
    post = vi.fn(async (_path: string, body: { apply: boolean }) => ({ status: 200, data: answer(body.apply, 3) }));
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

  const run = (...args: string[]) => snapshot("prune", ...args);

  async function snapshot(...argv: string[]): Promise<void> {
    const get = vi.fn(async (path: string) => {
      const kept = /^\/api\/rigs\/([^/]+)\/snapshots$/.exec(path);
      return kept ? readHistory(decodeURIComponent(kept[1]!)) : readSummary();
    });
    const client = { get, post };
    const deps: StatusDeps = { lifecycleDeps: lifecycleDeps(), clientFactory: () => client as unknown as DaemonClient };
    const command = snapshotCommand(deps);
    for (const sub of [command, ...command.commands]) sub.exitOverride().configureOutput({ writeErr: () => {} });
    await new Command().exitOverride().addCommand(command).parseAsync(["node", "rig", "snapshot", ...argv]);
  }

  it("asks for a preview unless --apply is given, by the rig's id", async () => {
    await run("solo", "--keep", "1");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]!.slice(0, 2)).toEqual([`/api/rigs/${RIG_ID}/snapshots/prune`, { keep: 1, apply: false }]);
    const text = out.join("\n");
    expect(text).toContain("Preview for rig 'solo': 3 of 5 manual snapshots would be deleted and 2 kept.");
    expect(text).toContain("snap-800  2026-12-05 00:00:00  a seat needs it to come back");
    expect(text).toContain("snap-002");
    expect(text).toContain("Nothing was deleted.");
  });

  it("--apply asks for the delete and reports what was deleted", async () => {
    await run("solo", "--keep", "1", "--apply");
    expect(post.mock.calls[0]![1]).toEqual({ keep: 1, apply: true });
    const text = out.join("\n");
    expect(text).toContain("Deleted 3 of 5 manual snapshots of rig 'solo'; kept 2.");
    expect(text).not.toContain("Nothing was deleted");
  });

  it("shortens a long list in text and says how many it left out; --json has every row", async () => {
    post.mockImplementation(async () => ({ status: 200, data: answer(false, 25) }));
    await run("solo", "--keep", "1");
    expect(out.join("\n")).toContain("... and 5 more (--json lists them all)");
    out.length = 0;
    await run("solo", "--keep", "1", "--json");
    expect(JSON.parse(out.join("\n"))).toEqual(answer(false, 25));
  });

  it("a refusal exits 1 with the daemon's reason, as JSON with --json", async () => {
    const refusal = { error: "Can't read which snapshots a seat or a restore still needs, so nothing was deleted.", code: "snapshot_dependencies_unreadable" };
    post.mockImplementation(async () => ({ status: 409, data: refusal }));
    await run("solo", "--keep", "1", "--apply");
    expect(err.join("\n")).toContain("nothing was deleted");
    expect(process.exitCode).toBe(1);
    await run("solo", "--keep", "1", "--apply", "--json");
    expect(JSON.parse(out.join("\n"))).toEqual(refusal);
  });

  it("passes on an id that no rig has any more, so a removed rig's snapshots can be pruned", async () => {
    await run("01M5REMOVEDRIG", "--keep", "1");
    expect(post.mock.calls[0]![0]).toBe("/api/rigs/01M5REMOVEDRIG/snapshots/prune");
  });

  it("sends nothing for a name two rigs share", async () => {
    rigs = [{ id: "rig-a", name: "solo", archivedAt: null }, { id: "rig-b", name: "solo", archivedAt: null }];
    await run("solo", "--keep", "1", "--apply");
    expect(post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // A removed rig's snapshots stay under its id, and another rig can later be given that id as its name.
  const REMOVED_ID = "01M5REMOVEDRIG";
  const keptRow = { ...row(1), kind: "manual", status: "complete" };
  const modes: Array<[string, string[]]> = [["the preview", []], ["--apply", ["--apply"]]];

  it.each(modes)("%s takes a removed rig's id with kept snapshots before an active rig of that name", async (_mode, flags) => {
    rigs = [{ id: RIG_ID, name: REMOVED_ID, archivedAt: null }];
    history = { [REMOVED_ID]: [keptRow] };
    await run(REMOVED_ID, "--keep", "1", ...flags);
    expect(post.mock.calls.map((call) => call[0])).toEqual([`/api/rigs/${REMOVED_ID}/snapshots/prune`]);
  });

  it.each(modes)("%s stops when the snapshots under the exact id can't be read", async (_mode, flags) => {
    for (const failed of [
      async () => ({ status: 503, data: { error: "unavailable" } }),
      async () => { throw new Error("socket hang up"); },
    ]) {
      process.exitCode = undefined;
      err.length = 0;
      readHistory = failed;
      await run("solo", "--keep", "1", ...flags);
      expect(post).not.toHaveBeenCalled();
      expect(err.join("\n")).toContain("Nothing was deleted");
      expect(process.exitCode).toBe(1);
    }
  });

  it.each(modes)("%s stops at a name an archived rig has too, and names both ids", async (_mode, flags) => {
    rigs = [{ id: "rig-old", name: "solo", archivedAt: "2026-12-01 00:00:00" }, { id: "rig-new", name: "solo", archivedAt: null }];
    await run("solo", "--keep", "1", ...flags);
    expect(post).not.toHaveBeenCalled();
    expect(err.join("\n")).toContain("rig-old, rig-new");
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ["a name", "solo", {}],
    ["an id", RIG_ID, {}],
    ["a removed rig's id that is now a name", REMOVED_ID, { [REMOVED_ID]: [keptRow] }],
  ] as Array<[string, string, Record<string, unknown[]>]>)("preview and --apply go to the same rig for %s", async (_what, handle, kept) => {
    rigs = [{ id: RIG_ID, name: handle === RIG_ID ? "solo" : handle, archivedAt: null }];
    history = kept;
    await run(handle, "--keep", "1");
    await run(handle, "--keep", "1", "--apply");
    // The preview's own next command names the id, so it still means that rig if the name means another one by then.
    const next = /rig snapshot prune (\S+) --keep 1 --apply/.exec(out.join("\n"));
    expect(next).not.toBeNull();
    rigs = [{ id: next![1]!, name: "renamed", archivedAt: null }, { id: "rig-other", name: handle, archivedAt: null }];
    await run(next![1]!, "--keep", "1", "--apply");
    const [preview, ...applied] = post.mock.calls.map((call) => call[0]);
    expect(applied).toEqual([preview, preview]);
  });

  const unreadableSummaries: Array<[string, () => Promise<{ status: number; data: unknown }>, string]> = [
    ["the request fails", async () => { throw new Error("socket hang up"); }, "socket hang up"],
    ["the answer is not 200", async () => ({ status: 503, data: { error: "unavailable" } }), "HTTP 503"],
    ["the answer is not a list", async () => ({ status: 200, data: {} }), "expected a list of rigs"],
  ];

  it.each(unreadableSummaries)("prunes and lists nothing when the rig list can't be read: %s", async (_what, failed, why) => {
    readSummary = failed;
    history = { [RIG_ID]: [keptRow] };
    for (const handle of ["solo", RIG_ID]) {
      for (const [argv, stopped] of [
        [["prune", handle, "--keep", "1"], "Nothing was deleted"],
        [["prune", handle, "--keep", "1", "--apply"], "Nothing was deleted"],
        [["list", handle], "Nothing was listed"],
      ] as Array<[string[], string]>) {
        process.exitCode = undefined;
        out.length = 0;
        err.length = 0;
        await snapshot(...argv);
        expect(post).not.toHaveBeenCalled();
        expect(out).toEqual([]);
        expect(err.join("\n")).toContain(why);
        expect(err.join("\n")).toContain(stopped);
        expect(process.exitCode).toBe(1);
      }
    }
  });

  it("lists a removed rig's snapshots by its id when the rig list reads fine", async () => {
    history = { [REMOVED_ID]: [keptRow] };
    await snapshot("list", REMOVED_ID);
    expect(out.join("\n")).toContain("snap-001");
    expect(process.exitCode).toBeUndefined();
  });

  it("the suggested delete line can be copied whole into a shell", async () => {
    await run("solo", "--keep", "1");
    const lines = out.join("\n").split("\n");
    const command = lines.indexOf(`rig snapshot prune ${RIG_ID} --keep 1 --apply`);
    expect(command).toBeGreaterThan(0);
    expect(lines[command - 1]).toBe("Nothing was deleted. --apply checks again first. To delete:");
  });

  it.each([[[]], [["--keep", "0"]], [["--keep", "all"]]])("refuses %j without asking the daemon", async (args) => {
    await expect(run("solo", ...args)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});
