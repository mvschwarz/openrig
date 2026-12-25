// A context poll resolves each running Codex seat's home through one ObservationPass: two observations per seat, the
// second one started after the seat's own check began. When a process listing takes longer than the pass's freshness
// limit (a busy host, a slow `ps`), the listing the previous seat finished with used to be expired already, because its
// age was counted from when it STARTED. Every seat then took two listings of its own instead of sharing one.
// These cells drive the production home resolver with an injected clock and a counted, delayed OS listing.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObservationPass } from "../src/domain/process-observation-pass.js";
import { observeCodexPaneProcess, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { codexObservationHomeForSession } from "../src/domain/seat-runtime-home.js";

const open: Database.Database[] = [];
afterEach(() => { for (const d of open.splice(0)) d.close(); });

const startedAt = "Sat Jan  1 12:00:00 2000";
const token = (i: number) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`;
/** Seat i: a shell (pid 100*i) running Codex (pid 100*i+3) that resumed token i. */
const seatRows = (i: number, codexPid = 100 * i + 3): NativeProcessRow[] => [
  { pid: 100 * i, ppid: 1, pgid: 100 * i, tpgid: 100 * i + 3, executableName: "zsh", command: "-zsh", startedAt },
  { pid: codexPid, ppid: 100 * i, pgid: 100 * i + 3, tpgid: 100 * i + 3, executableName: "codex",
    command: `/opt/native/codex resume ${token(i)}`, argv: ["/opt/native/codex", "resume", token(i)], startedAt },
];

function seats(n: number) {
  const d = new Database(":memory:"); open.push(d);
  d.exec(`CREATE TABLE sessions(id TEXT, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings(node_id TEXT, tmux_session TEXT, tmux_pane TEXT, id TEXT, updated_at TEXT);`);
  for (let i = 1; i <= n; i++) {
    d.prepare("INSERT INTO sessions VALUES (?, ?, ?, 'running')").run(`s${i}`, `n${i}`, `seat${i}@rig`);
    d.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, 'v1')").run(`n${i}`, `seat${i}@rig`, `%${i}`, `b${i}`);
  }
  return d;
}

/** One context poll over `n` Codex seats, wired as startup.ts wires it: one pass, one lister per seat over the
 *  shared base. Each OS listing takes `listingMs` on the injected clock; `betweenSeatsMs` is the poll's other work. */
async function poll(opts: { n: number; listingMs: number; betweenSeatsMs?: number; freshnessMs?: number;
  tableAt?: (listing: number) => NativeProcessRow[] }) {
  const d = seats(opts.n);
  let t = 0, listings = 0;
  const tableAt = opts.tableAt ?? (() => Array.from({ length: opts.n }, (_, k) => seatRows(k + 1)).flat());
  const base = vi.fn(async () => {
    const listing = ++listings;
    await Promise.resolve();
    t += opts.listingMs;
    return tableAt(listing).map(row => ({ ...row, listing }));
  });
  const pass = new ObservationPass({ now: () => t, ...(opts.freshnessMs ? { freshnessMs: opts.freshnessMs } : {}) });
  const seen: number[][] = [];
  const homes: string[] = [];
  for (let i = 1; i <= opts.n; i++) {
    const listProcesses = pass.lister(base);
    const tables: number[] = [];
    const selected = await codexObservationHomeForSession(d, `seat${i}@rig`, {
      observe: async (target) => {
        const observed = await observeCodexPaneProcess({ target, tmux: { getPanePid: async () => 100 * i },
          listProcesses: async () => { const rows = await listProcesses(); tables.push((rows[0] as { listing: number }).listing); return rows; } });
        return observed ? { pid: observed.process.pid, fingerprint: observed.fingerprint } : null;
      },
      readHome: async pid => `/homes/${pid}`,
    });
    seen.push(tables);
    homes.push(selected.kind === "home" ? String(selected.home) : selected.kind);
    t += opts.betweenSeatsMs ?? 0;
  }
  return { listings: base.mock.calls.length, seen, homes };
}

describe("a context poll's Codex home checks through one pass", () => {
  it("share listings when each listing is quick: one more listing than seats", async () => {
    const r = await poll({ n: 6, listingMs: 50, betweenSeatsMs: 20 });
    expect(r.homes).toEqual([103, 203, 303, 403, 503, 603].map(pid => `/homes/${pid}`));
    expect(r.listings).toBe(7);
  });

  it("still share listings when each listing takes longer than the freshness limit", async () => {
    const r = await poll({ n: 6, listingMs: 3_900, betweenSeatsMs: 20 });
    expect(r.homes).toEqual([103, 203, 303, 403, 503, 603].map(pid => `/homes/${pid}`));
    // Two per seat (12) before; each seat now starts from the listing the previous seat finished with.
    expect(r.listings).toBe(7);
  });

  it("give every seat two different observations, the second taken after its own first check began", async () => {
    const r = await poll({ n: 4, listingMs: 3_900, betweenSeatsMs: 20 });
    expect(r.seen).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]]);
  });

  it("refuse a seat whose Codex was replaced between its two observations, even when its first was shared", async () => {
    // Seat 2's Codex is replaced (same shell, new pid) in every listing after the second.
    const tableAt = (listing: number) => [...seatRows(1), ...seatRows(2, listing > 2 ? 299 : 203), ...seatRows(3)];
    const r = await poll({ n: 3, listingMs: 3_900, betweenSeatsMs: 20, tableAt });
    expect(r.homes).toEqual(["/homes/103", "unknown", "/homes/303"]);
    expect(r.seen[1]).toEqual([2, 3]);
  });

  it("never reuse a listing that finished longer ago than the freshness limit", async () => {
    // The poll's other work between seats outlasts the limit: every seat takes its own two listings.
    const r = await poll({ n: 3, listingMs: 3_900, betweenSeatsMs: 2_001 });
    expect(r.listings).toBe(6);
    expect(r.seen).toEqual([[1, 2], [3, 4], [5, 6]]);
  });
});

describe("ObservationPass freshness", () => {
  it("counts a finished listing's age from when it finished", async () => {
    let t = 0, n = 0;
    const base = vi.fn(async () => { await Promise.resolve(); t += 5_000; return [{ pid: ++n }]; });
    const pass = new ObservationPass({ freshnessMs: 1_000, now: () => t });
    expect(await pass.lister(base)()).toEqual([{ pid: 1 }]);
    t += 1_000;
    expect(await pass.lister(base)()).toEqual([{ pid: 1 }]);
    t += 1;
    expect(await pass.lister(base)()).toEqual([{ pid: 2 }]);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("still joins an in-flight listing only within the limit of its start", async () => {
    let t = 0, n = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const base = vi.fn(async () => { const id = ++n; if (id === 1) await gate; return [{ pid: id }]; });
    const pass = new ObservationPass({ freshnessMs: 1_000, now: () => t });
    const slow = pass.lister(base)();
    t = 1_001;
    expect(await pass.lister(base)()).toEqual([{ pid: 2 }]);
    release();
    expect(await slow).toEqual([{ pid: 1 }]);
  });

  it("never reuses a failed listing, however recently it finished", async () => {
    let n = 0;
    const base = vi.fn(async () => { if (++n === 1) throw new Error("ps ENOMEM"); return [{ pid: n }]; });
    const own = vi.fn(async () => [{ pid: 99 }]);
    const pass = new ObservationPass({ now: () => 0 });
    expect(await pass.lister(base, own)()).toEqual([{ pid: 99 }]);
    expect(await pass.lister(base, own)()).toEqual([{ pid: 2 }]);
  });
});
