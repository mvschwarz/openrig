// #4249: `rig compaction-packets`. The rules are tested beside the module (daemon/test/compaction-packet-retention.test.ts) and the
// routes' contract in daemon/test/compaction-packet-routes.test.ts. These cases prove the command: nothing is sent without
// an explicit limit, a limit is checked before any request, and a release carries the whole identity it was given.

import { afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compactionPacketsCommand } from "../src/commands/compaction-packets.js";
import { DaemonClient, terminalAuthHeaders } from "../src/client.js";
import { compactionRoutes } from "../../daemon/src/routes/compaction.js";

vi.mock("../src/daemon-lifecycle.js", () => ({ getDaemonStatus: async () => ({ state: "running", port: 7433 }), getDaemonUrl: () => "http://fixture" }));

const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function fake(data: Record<string, unknown> = {}, status = 200) {
  const out: string[] = []; const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((m: unknown) => { out.push(String(m)); });
  vi.spyOn(console, "error").mockImplementation((m: unknown) => { err.push(String(m)); });
  const post = vi.fn(async () => ({ status, data }));
  const cmd = compactionPacketsCommand({ lifecycleDeps: {} as never, clientFactory: () => ({ post }) as never });
  return { post, cmd, out, err };
}
const run = (f: ReturnType<typeof fake>, ...args: string[]) => f.cmd.parseAsync(["node", "rig", ...args]);

it("preview with a limit asks the daemon with that limit, sends the terminal auth headers and prints plainly", async () => {
  const f = fake({ enabled: true, limit: 2, roots: ["/p"], eligibleCount: 1, eligibleBytes: 40, bytesKind: "file-size",
    sessions: { s1: { eligible: [{ jobId: "j", bytes: 40 }], kept: [{ jobId: "k", reason: "latest-usable" }], overLimit: false } }, notCovered: [] });
  await run(f, "preview", "--limit", "2");
  expect(f.post).toHaveBeenCalledWith("/api/compaction/packets/preview", { limit: 2 }, { headers: terminalAuthHeaders() });
  expect(f.out.join("\n")).toContain("With --limit 2: 1 packet(s) would be removed, about 40 bytes of file size (not disk space freed).");
  expect(f.out.join("\n")).toContain("kept: 1 latest-usable");
});

it("preview with no limit says nothing would be removed and invents no default", async () => {
  const f = fake({ enabled: false, limit: null, roots: [], eligibleCount: 0, eligibleBytes: 0, bytesKind: "file-size", sessions: {}, notCovered: [] });
  await run(f, "preview");
  expect(f.post.mock.calls[0]![1]).toEqual({});
  expect(f.out.join("\n")).toContain("nothing would be removed");
});

it("apply without --limit is refused by the command before any request", async () => {
  const f = fake();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  f.cmd.exitOverride();
  for (const sub of f.cmd.commands) sub.exitOverride();
  await expect(run(f, "apply")).rejects.toThrow(/--limit/);
  expect(f.post).not.toHaveBeenCalled();
});

it.each(["0", "-1", "1.5", "two"])("a limit of %s is refused before any request", async (limit) => {
  const f = fake();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  f.cmd.exitOverride();
  await expect(run(f, "apply", "--limit", limit)).rejects.toThrow(/whole number/);
  expect(f.post).not.toHaveBeenCalled();
});

it("apply reports what it removed and what it kept, and says protected packets are never removed", async () => {
  const f = fake({ removed: [{ session: "s1", jobId: "a" }], skipped: [{ session: "s1", jobId: "b", reason: "open-claim" }], overLimit: ["s1"] });
  await run(f, "apply", "--limit", "1");
  expect(f.post).toHaveBeenCalledWith("/api/compaction/packets/apply", { limit: 1 }, { headers: terminalAuthHeaders() });
  const text = f.out.join("\n");
  expect(text).toContain("Removed 1 packet(s); skipped 1");
  expect(text).toContain("kept s1 b: open-claim");
  expect(text).toContain("held or protected packets are never removed");
});

it("release sends the whole identity it was given; an empty attempt becomes null", async () => {
  const f = fake({ ok: true });
  await run(f, "release", "--session", "s1", "--job", "j", "--claim", "c", "--attempt", "", "--occupant", "s1#g1");
  expect(f.post).toHaveBeenCalledWith("/api/compaction/packets/release", { session: "s1", jobId: "j", claimId: "c", attemptId: null, occupant: "s1#g1" }, { headers: terminalAuthHeaders() });
  expect(f.out).toEqual(["Released."]);
});

it("a refused release says the hold stays open and exits 1", async () => {
  const f = fake({ ok: false, reason: "mismatch" }, 409);
  await run(f, "release", "--session", "s1", "--job", "j", "--claim", "c", "--attempt", "a", "--occupant", "o");
  expect(f.err.join("\n")).toContain("Not released (mismatch): the hold stays open and the packet stays kept.");
  expect(process.exitCode).toBe(1);
});

it("a daemon that is not running is said plainly and nothing is sent", async () => {
  const mod = await import("../src/daemon-lifecycle.js");
  vi.spyOn(mod, "getDaemonStatus").mockResolvedValueOnce({ state: "stopped" } as never);
  const f = fake();
  await run(f, "preview", "--limit", "1");
  expect(f.err.join("\n")).toContain("Daemon is not running");
  expect(f.post).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

// The command, the real client and the real route over one packet folder, without a listener.
it("release through the real route ends a hold: apply keeps the packet while held and removes it after", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-packets-")); homes.push(home);
  const retention = createRequire(import.meta.url)("../../daemon/assets/plugins/openrig-core/hooks/scripts/packet-retention.cjs") as {
    recordKeep(i: Record<string, unknown>): { ok: boolean }; claimPacket(i: Record<string, unknown>): { ok: boolean; claimId: string };
  };
  const make = (n: number) => {
    const jobId = `job-${n}`; const dir = join(home, "run", "compaction-restore", `s1-${n}`);
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "restore-instructions.md"), "x\n");
    mkdirSync(join(home, "compaction", "packet-jobs"), { recursive: true });
    writeFileSync(join(home, "compaction", "packet-jobs", `s1.${jobId}.result.json`), `${JSON.stringify({ jobId, ok: true, outputDir: dir, published: true, endedAt: `2026-12-02T10:00:0${n}Z` })}\n`);
    retention.recordKeep({ home, session: "s1", jobId, now: `2026-12-02T10:00:0${n}Z` });
    return { jobId, dir };
  };
  const a = make(1); make(2);
  const held = retention.claimPacket({ home, session: "s1", jobId: a.jobId, attemptId: "attempt-1", occupant: "s1#g1", reader: "bridge" });
  const app = new Hono().route("/api/compaction", compactionRoutes({ bearerToken: null, home }));
  const client = new DaemonClient("http://fixture", { fetchImpl: async (url, init) => app.request(new Request(String(url), init)) });
  vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  const command = () => compactionPacketsCommand({ lifecycleDeps: {} as never, clientFactory: () => client });
  await command().parseAsync(["node", "rig", "apply", "--limit", "1"]);
  expect(existsSync(a.dir)).toBe(true);
  await command().parseAsync(["node", "rig", "release", "--session", "s1", "--job", a.jobId, "--claim", held.claimId, "--attempt", "attempt-1", "--occupant", "s1#g1"]);
  expect(process.exitCode ?? 0).toBe(0);
  await command().parseAsync(["node", "rig", "apply", "--limit", "1"]);
  expect(existsSync(a.dir)).toBe(false);
});
