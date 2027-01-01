// OPR.0.5.3.10 mini-req 3 — the census contract: coalescing, freshness reuse,
// honest failure. Deterministic (injected lister + clock).
import { afterEach, describe, it, expect, vi } from "vitest";
import { ProcessCensus } from "../src/domain/process-census.js";
import { paneClaudeSessionIdArgument } from "../src/domain/model-divergence/current-generation-record.js";
import * as processTable from "../src/domain/process-table.js";
import { restoreProc, serveFakeProc } from "./helpers/fake-proc.js";

const ROWS = [{ pid: 1, ppid: 0, command: "init" }];
afterEach(() => { restoreProc(); });

describe("ProcessCensus", () => {
  it("finds a native Windows Claude session through the default census", async () => {
    const id = "daaeb7b4-841b-45cb-8a33-b062e0ce8296";
    const table = vi.spyOn(processTable, "readProcessTable").mockResolvedValueOnce([
      { pid: 10, ppid: 1, platform: "win32", executableName: "pwsh.exe", executablePath: "C:\\bin\\pwsh.exe",
        command: "C:\\bin\\pwsh.exe", startedAt: "2026-12-18T21:00:00Z" },
      { pid: 20, ppid: 10, platform: "win32", executableName: "claude.exe", executablePath: "C:\\bin\\claude.exe",
        command: `"C:\\bin\\claude.exe" --session-id ${id}`, startedAt: "2026-12-18T21:00:01Z" },
    ]);
    try {
      const census = new ProcessCensus();
      expect(await paneClaudeSessionIdArgument("seat", { getPanePid: async () => 10, listProcesses: census.cycleLister() }))
        .toEqual({ ok: true, id });
    } finally { table.mockRestore(); }
  });

  it("coalesces concurrent callers onto ONE in-flight enumeration", async () => {
    let release!: (rows: typeof ROWS) => void;
    const list = vi.fn(() => new Promise<typeof ROWS>((r) => { release = r; }));
    const census = new ProcessCensus({ list, now: () => 0 });
    const a = census.list();
    const b = census.list();
    release(ROWS);
    expect(await a).toBe(ROWS);
    expect(await b).toBe(ROWS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("reuses a recent SUCCESSFUL census inside the freshness window; refetches after it", async () => {
    let t = 0;
    const list = vi.fn(async () => ROWS);
    const census = new ProcessCensus({ list, freshnessMs: 1000, now: () => t });
    await census.list();
    t = 900;
    await census.list();
    expect(list).toHaveBeenCalledTimes(1);
    t = 1001;
    await census.list();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("refreshes once for concurrent identity rechecks and retries after a failed recheck", async () => {
    const list = vi.fn(async () => ROWS);
    const census = new ProcessCensus({ list, now: () => 0 });
    await census.list();
    list.mockRejectedValueOnce(new Error("process list unavailable"));
    const checks = await Promise.allSettled([census.listFresh(), census.listFresh()]);
    expect(checks.map(check => check.status)).toEqual(["rejected", "rejected"]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(await census.list()).toEqual(ROWS);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it.each(["succeeds", "fails"])("keeps the forced census when an older identity recheck %s late", async outcome => {
    let finishEarlier!: () => void;
    const newerRows = [{ pid: 2, ppid: 1, command: "omp" }];
    const list = vi.fn(async () => newerRows).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishEarlier = () => outcome === "succeeds" ? resolve(ROWS) : reject(new Error("earlier census failed"));
    }));
    const census = new ProcessCensus({ list, now: () => 0 });
    const earlier = census.listFresh();
    await Promise.resolve();
    expect(list).toHaveBeenCalledTimes(1);
    const forced = census.list({ fresh: true });
    expect(list).toHaveBeenCalledTimes(2);
    expect(await forced).toBe(newerRows);
    finishEarlier();
    if (outcome === "succeeds") expect(await earlier).toBe(ROWS);
    else await expect(earlier).rejects.toThrow("earlier census failed");
    expect(await census.list()).toBe(newerRows);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("a FAILED enumeration rejects every coalesced caller, caches nothing, and the next call retries", async () => {
    let calls = 0;
    const list = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error("ps ENOMEM");
      return ROWS;
    });
    const census = new ProcessCensus({ list, freshnessMs: 60_000, now: () => 0 });
    const a = census.list();
    const b = census.list();
    await expect(a).rejects.toThrow("ps ENOMEM");
    await expect(b).rejects.toThrow("ps ENOMEM");
    // Failure was NOT cached as success: the next call actually retries.
    expect(await census.list()).toBe(ROWS);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("cycleLister: at most one underlying census for the cycle, lazily — an idle cycle spawns nothing", async () => {
    const list = vi.fn(async () => ROWS);
    const census = new ProcessCensus({ list, freshnessMs: 0, now: (() => { let t = 0; return () => (t += 10_000); })() });
    const idle = census.cycleLister();
    void idle; // never invoked — no census
    expect(list).toHaveBeenCalledTimes(0);
    const cycle = census.cycleLister();
    await cycle();
    await cycle();
    await cycle();
    // freshness window is defeated by the advancing clock, yet the cycle memo holds: one fetch.
    expect(list).toHaveBeenCalledTimes(1);
    // A NEW cycle fetches again (stale window).
    await census.cycleLister()();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("fresh read bypasses an earlier in-flight shared readProcessTable() snapshot", async () => {
    const startedAt = "Fri Oct  2 20:00:00 2026";
    serveFakeProc([
      { pid: 10, ppid: 1, pgid: 10, tpgid: 20, name: "zsh", startedAt, command: "zsh" },
      { pid: 20, ppid: 10, pgid: 20, tpgid: 20, name: "claude", startedAt, command: "claude --session-id A" },
    ]);
    const inFlight = processTable.readProcessTable();
    serveFakeProc([
      { pid: 10, ppid: 1, pgid: 10, tpgid: 21, name: "zsh", startedAt, command: "zsh" },
      { pid: 21, ppid: 10, pgid: 21, tpgid: 21, name: "claude", startedAt, command: "claude --session-id B" },
    ]);
    const census = new ProcessCensus({ freshnessMs: 0 });
    const [staleRows, freshRows] = await Promise.all([inFlight, census.list({ fresh: true })]);
    expect(staleRows.map((row) => row.pid)).toEqual([10, 20]);
    expect(freshRows.map((row) => row.pid)).toEqual([10, 21]);
  });
});
