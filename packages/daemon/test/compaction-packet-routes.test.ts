// #4249: the daemon routes behind `rig compaction-packets preview | apply | release`. The rules are tested in
// compaction-packet-retention.test.ts; these prove the routes' own contract: opt-in limit, refusal of a missing or
// invalid limit, release bound to its claim, and the bearer check the other compaction routes use.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { compactionRoutes } from "../src/routes/compaction.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const retention = createRequire(import.meta.url)(resolve(HERE, "..", "assets", "plugins", "openrig-core", "hooks", "scripts", "packet-retention.cjs")) as {
  recordKeep(input: { home: string; session: string; jobId: string; now?: string; untilByte?: number | null }): { ok: boolean };
  claimPacket(input: Record<string, unknown>): { ok: boolean; claimId?: string };
};

let home: string;
let stamp = 0;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "packet-routes-")); stamp = 0; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function publish(session: string): { jobId: string; dir: string } {
  stamp += 1;
  const jobId = `job-${session}-${stamp}`;
  const dir = join(home, "run", "compaction-restore", `${session}-${stamp}`);
  mkdirSync(dir, { recursive: true });
  for (const f of ["transcript.txt", "transcript-narrative.txt", "touched-files.md", "restore-instructions.md"]) writeFileSync(join(dir, f), "x\n");   // what the writer publishes before its summary
  writeFileSync(join(dir, "restore-summary.json"), `${JSON.stringify({ sessionId: `sid-${jobId}`, records: 1 })}\n`);
  mkdirSync(join(home, "compaction", "packet-jobs"), { recursive: true });
  writeFileSync(join(home, "compaction", "packet-jobs", `${session}.${jobId}.result.json`),
    `${JSON.stringify({ jobId, ok: true, outputDir: dir, published: true, endedAt: `2026-12-02T10:00:0${stamp}Z` })}\n`);
  expect(retention.recordKeep({ home, session, jobId, now: `2026-12-02T10:00:0${stamp}Z` }).ok).toBe(true);
  return { jobId, dir };
}

const app = (bearerToken: string | null = null) => new Hono().route("/api/compaction", compactionRoutes({ bearerToken, home }));
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app().request(`/api/compaction/packets/${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("compaction packet routes", () => {
  it("preview with a limit lists what would go and why the rest stays, and changes nothing", async () => {
    const a = publish("s1"); const b = publish("s1");
    const res = await post("preview", { limit: 1 });
    expect(res.status).toBe(200);
    const body = await res.json() as { enabled: boolean; eligibleCount: number; sessions: Record<string, { eligible: Array<{ jobId: string }>; kept: Array<{ jobId: string; reason: string }> }> };
    expect(body).toMatchObject({ enabled: true, eligibleCount: 1 });
    expect(body.sessions.s1.eligible.map((e) => e.jobId)).toEqual([a.jobId]);
    expect(body.sessions.s1.kept).toContainEqual({ jobId: b.jobId, reason: "latest-usable" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("preview with no limit says the limit is off; it never invents a default", async () => {
    publish("s1"); publish("s1");
    const body = await (await post("preview", {})).json() as { enabled: boolean; limit: number | null; eligibleCount: number };
    expect(body).toMatchObject({ enabled: false, limit: null, eligibleCount: 0 });
  });

  it.each([0, -1, 1.5, "2", true])("a limit of %j is refused by preview and by apply, and nothing is removed", async (limit) => {
    const a = publish("s1"); publish("s1");
    for (const verb of ["preview", "apply"]) {
      const res = await post(verb, { limit });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "limit_invalid" });
    }
    expect(existsSync(a.dir)).toBe(true);
  });

  it("apply without a limit is refused: there is no default and no standing setting", async () => {
    const a = publish("s1"); publish("s1");
    const res = await post("apply", {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "limit_required" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("apply with a limit removes the older packet and keeps the newest", async () => {
    const a = publish("s1"); const b = publish("s1");
    const res = await post("apply", { limit: 1 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ removed: [{ session: "s1", jobId: a.jobId }], skipped: [], overLimit: [] });
    expect(existsSync(a.dir)).toBe(false);
    expect(existsSync(b.dir)).toBe(true);
  });

  it("release ends the claim it names, and only for the attempt and occupant it was taken for", async () => {
    const a = publish("s1"); publish("s1");
    const held = retention.claimPacket({ home, session: "s1", jobId: a.jobId, attemptId: "attempt-1", occupant: "s1#gen1", reader: "bridge" }) as { claimId: string };
    const ids = { session: "s1", jobId: a.jobId, claimId: held.claimId, attemptId: "attempt-1", occupant: "s1#gen1" };
    const wrong = await post("release", { ...ids, occupant: "s1#gen2" });
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ ok: false, reason: "mismatch" });
    expect((await (await post("apply", { limit: 1 })).json() as { removed: unknown[] }).removed).toEqual([]);
    const right = await post("release", ids);
    expect(right.status).toBe(200);
    expect(await right.json()).toMatchObject({ ok: true });
    expect((await (await post("apply", { limit: 1 })).json() as { removed: unknown[] }).removed).toHaveLength(1);
  });

  it("release refuses a body that leaves out a part of the claim's identity", async () => {
    const res = await post("release", { session: "s1", jobId: "j", claimId: "c" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "release_invalid" });
  });

  it("with a bearer token set, every packet route refuses a request without it", async () => {
    for (const verb of ["preview", "apply", "release"]) {
      const res = await app("secret").request(`/api/compaction/packets/${verb}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(401);
    }
  });
});

describe("compaction packet claim route (#4349)", () => {
  const body = (extra: Record<string, unknown> = {}) => ({ session: "s1", occupant: "s1#g2", attemptId: "lookup-1", ...extra });

  it("takes a fresh claim on the exact packet, returns its release command, and apply keeps the packet while it is held", async () => {
    const a = publish("s1"); publish("s1");
    const res = await post("claim", body({ jobId: a.jobId }));
    expect(res.status).toBe(200);
    const got = await res.json() as { ok: boolean; outputDir: string; release: string; claimId: string };
    expect(got).toMatchObject({ ok: true, outputDir: a.dir });
    expect(got.release).toContain(`--claim '${got.claimId}'`);
    const applied = await (await post("apply", { limit: 1 })).json() as { removed: unknown[]; skipped: Array<{ jobId: string; reason: string }> };
    expect(applied.removed).toEqual([]);
    expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "open-claim" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("a packet cleanup already took comes back unavailable with the rebuild answer, and no claim is made", async () => {
    const a = publish("s1"); publish("s1");
    await post("apply", { limit: 1 });
    const res = await post("claim", body({ jobId: a.jobId }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, reason: "unavailable", rebuild: { available: false, reason: "transcript-unknown" } });
  });

  it.each([{ jobId: undefined }, { occupant: "" }, { session: 7 }, { attemptId: "" }])("a claim body missing part of its identity (%j) is refused", async (patch) => {
    const a = publish("s1");
    const res = await post("claim", { ...body({ jobId: a.jobId }), ...patch });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "claim_invalid" });
  });
});

describe("packet routes refuse names that are not the writer's identifiers (#4349 review)", () => {
  it.each([
    ["claim", { session: "../escape", jobId: "job-1", occupant: "o" }],
    ["claim", { session: "s1", jobId: "../job", occupant: "o" }],
    ["claim", { session: "s1", jobId: "job.1", occupant: "o" }],
    ["release", { session: "s1", jobId: "a/b", claimId: "c", attemptId: null, occupant: "o" }],
  ])("%s with %j is refused with 400 and nothing is read or written", async (route, payload) => {
    publish("s1");
    const jobs = join(home, "compaction", "packet-jobs");
    const before = readdirSync(jobs).sort();
    const res = await post(route, payload);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: route === "claim" ? "claim_invalid" : "release_invalid" });
    expect(readdirSync(jobs).sort()).toEqual(before);
  });
});
