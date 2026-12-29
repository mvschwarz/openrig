// /api/scopes reads only what the asked-for view returns. Every file read in this file's module graph is recorded.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const reads = vi.hoisted(() => [] as string[]);
const failReaddir = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((p: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
    reads.push(String(p));
    return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof real.readFileSync;
  const readdirSync = ((p: Parameters<typeof real.readdirSync>[0], ...rest: unknown[]) => {
    if (failReaddir.path !== null && String(p) === failReaddir.path) {
      throw Object.assign(new Error("EACCES: permission denied, scandir '" + String(p) + "'"), { code: "EACCES" });
    }
    return (real.readdirSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof real.readdirSync;
  return { ...real, readFileSync, readdirSync, default: { ...real, readFileSync, readdirSync } };
});

const fs = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");
const { scopesRoutes } = await import("../src/routes/scopes.js");

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-reads-"));
  for (const [mission, slice] of [["release-x", "01-thing"], ["release-x", "02-other"], ["release-y", "01-more"]] as const) {
    const sliceDir = path.join(root, mission, "slices", slice);
    fs.mkdirSync(path.join(sliceDir, "proof"), { recursive: true });
    fs.writeFileSync(path.join(sliceDir, "README.md"),
      `---\nid: OPR.${slice}\nstatus: spec\nstage: building\napproved-spec-by: pm@x\napproved-spec-at: 2026-08-06T10:00:00.000Z\n---\n\n# ${slice}\n\n## Intent\n\nDo it.\n\n## Proof contract\n\n- [ ] Works — captured.\n`);
    fs.writeFileSync(path.join(sliceDir, "proof", "qa.md"), `---\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "1"\n---\nx`);
    fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "narrative only");
  }
  return root;
}

function appWith(root: string, opts: { registry?: unknown; fetchImpl?: typeof fetch } = {}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: root } as never);
    if (opts.registry) c.set("hostRegistryLoader" as never, () => opts.registry);
    if (opts.fetchImpl) c.set("remoteFetchImpl" as never, opts.fetchImpl);
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
  return app;
}

const byName = <T extends { mission?: string; dirName?: unknown }>(rows: T[], key: "mission" | "dirName", name: string): T => rows.find((r) => r[key] === name)!;
const under = (paths: string[], part: string) => paths.filter((p) => p.split(path.sep).includes(part) || p.endsWith(part));

describe("/api/scopes reads only what the view returns", () => {
  let root: string;
  beforeEach(() => { root = scaffold(); reads.length = 0; });

  it("counts=1 lists each slice's identity and status from its node file alone", async () => {
    const body = await (await appWith(root).request("/api/scopes?counts=1")).json() as {
      missions: Array<{ mission: string; slices: Array<Record<string, unknown>>; readiness?: unknown }>;
    };
    expect(body.missions.map((m) => [m.mission, m.slices.length]).sort()).toEqual([["release-x", 2], ["release-y", 1]]);
    expect(byName(byName(body.missions, "mission", "release-x").slices, "dirName", "01-thing")).toEqual({
      dirName: "01-thing", id: "OPR.01-thing", displayName: "01-thing", status: "spec", stage: "building",
      locks: { spec: { by: "pm@x", at: "2026-08-06T10:00:00.000Z" }, delivery: null },
    });
    expect(body.missions.every((m) => m.readiness === undefined)).toBe(true);
    // One read per slice, its node file: no proof drops, no PROGRESS.md, no readiness inputs.
    expect(reads.filter((p) => p.startsWith(root)).map((p) => path.relative(root, p)).sort()).toEqual([
      "release-x/slices/01-thing/README.md", "release-x/slices/02-other/README.md", "release-y/slices/01-more/README.md",
    ]);
  });

  it("the plain list keeps its shape and no longer reads the narrative it doesn't return", async () => {
    const body = await (await appWith(root).request("/api/scopes")).json() as {
      missions: Array<{ mission: string; slices: Array<Record<string, unknown>>; readiness: unknown }>;
    };
    const mission = byName(body.missions, "mission", "release-x");
    const slice = byName(mission.slices, "dirName", "01-thing");
    expect(slice).toMatchObject({ dirName: "01-thing", status: "spec", proof: { paired: 1, total: 1 } });
    expect(slice).toHaveProperty("readiness");
    expect(mission).toHaveProperty("readiness");
    expect(slice).not.toHaveProperty("narrative");
    expect(under(reads.filter((p) => p.startsWith(root)), "PROGRESS.md")).toEqual([]);
  });

  it("detail=1 still carries the narrative", async () => {
    const body = await (await appWith(root).request("/api/scopes?detail=1&counts=1")).json() as {
      missions: Array<{ mission: string; slices: Array<{ dirName: string; narrative: string | null; intent: string }> }>;
    };
    expect(byName(byName(body.missions, "mission", "release-x").slices, "dirName", "01-thing")).toMatchObject({ narrative: "narrative only", intent: "Do it." });
  });

  it("never opens files outside missionsRoot through symlinks or frontmatter escapes during projection or readiness", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-outside-"));
    try {
      const outsideReal = fs.realpathSync.native(outside);
      fs.writeFileSync(path.join(outside, "secret-qa.md"), "---\nartifact_type: qa\nverdict: PASS\nevidences:\n  - \"1\"\n---\nx");
      fs.writeFileSync(path.join(outside, "secret-prd.md"), "# PRD\n\n## Proof contract\n\n- [ ] Secret\n");
      fs.writeFileSync(path.join(outside, "secret-mission.yaml"), "metadata:\n  status: active\nslices: []\n");
      fs.writeFileSync(path.join(outside, "secret-progress.md"), "secret progress");

      // Separate slice per escape vector so an earlier rejection cannot mask later reads.
      const prdSlice = path.join(root, "release-x", "slices", "03a-prd-escape");
      fs.mkdirSync(prdSlice, { recursive: true });
      fs.writeFileSync(path.join(prdSlice, "SPEC.md"), "# PRD Esc\n");
      fs.symlinkSync(path.join(outside, "secret-prd.md"), path.join(prdSlice, "IMPLEMENTATION-PRD.md"));

      const proofSlice = path.join(root, "release-x", "slices", "03b-proof-escape");
      fs.mkdirSync(path.join(proofSlice, "proof"), { recursive: true });
      fs.writeFileSync(path.join(proofSlice, "SPEC.md"), "# Proof Esc\n\n## Proof contract\n\n- [ ] Works.\n");
      fs.symlinkSync(path.join(outside, "secret-qa.md"), path.join(proofSlice, "proof", "qa.md"));

      const lockedSlice = path.join(root, "release-x", "slices", "03c-locked-escape");
      fs.mkdirSync(lockedSlice, { recursive: true });
      fs.writeFileSync(
        path.join(lockedSlice, "SPEC.md"),
        `---\nid: OPR.ESC\nlocked-artifacts:\n  - kind: spec\n    path: ${path.relative(lockedSlice, path.join(outside, "secret-prd.md"))}\n---\n\n# Locked Esc\n`,
      );

      const lockedSymlinkSlice = path.join(root, "release-x", "slices", "03d-locked-link");
      fs.mkdirSync(lockedSymlinkSlice, { recursive: true });
      fs.writeFileSync(
        path.join(lockedSymlinkSlice, "SPEC.md"),
        "---\nid: OPR.ESC.LINK\nlocked-artifacts:\n  - kind: spec\n    path: linked-spec.md\n---\n\n# Locked Link\n",
      );
      fs.symlinkSync(path.join(outside, "secret-prd.md"), path.join(lockedSymlinkSlice, "linked-spec.md"));

      const progressSlice = path.join(root, "release-x", "slices", "03e-progress-escape");
      fs.mkdirSync(progressSlice, { recursive: true });
      fs.writeFileSync(path.join(progressSlice, "SPEC.md"), "# Progress Esc\n");
      fs.symlinkSync(path.join(outside, "secret-progress.md"), path.join(progressSlice, "PROGRESS.md"));

      fs.symlinkSync(path.join(outside, "secret-mission.yaml"), path.join(root, "release-x", "mission.yaml"));

      reads.length = 0;
      const app = appWith(root, { registry: { ok: true, registry: { hosts: [] } } });
      expect((await app.request("/api/scopes?detail=1")).status).toBe(200);
      expect((await app.request("/api/scopes?mission=release-x")).status).toBe(200);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=03a-prd-escape")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=03b-proof-escape")).status).toBe(400);
      const lockedRes = await app.request("/api/scopes/slice?mission=release-x&slice=03c-locked-escape");
      expect(lockedRes.status).toBe(200);
      expect((await lockedRes.json() as { specShaShort: string | null }).specShaShort).toBeNull();
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=03d-locked-link")).status).toBe(400);
      expect((await app.request("/api/scopes/narrative?mission=release-x&slice=03e-progress-escape")).status).toBe(400);
      expect((await app.request("/api/scopes?counts=1")).status).toBe(200);
      expect((await app.request("/api/scopes/fleet")).status).toBe(200);

      const leakedReads = reads.filter((p) => {
        const resolved = path.resolve(p);
        if (resolved.startsWith(outside) || resolved.startsWith(outsideReal)) return true;
        try {
          const canonical = fs.realpathSync.native(p);
          return canonical.startsWith(outsideReal);
        } catch {
          return false;
        }
      });
      expect(leakedReads).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("propagates directory-read failures from missionIo so unreadable journals yield unknown readiness", async () => {
    const sliceDir = path.join(root, "release-x", "slices", "01-thing");
    const judgmentsDir = path.join(sliceDir, "proof", "judgments");
    fs.mkdirSync(judgmentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(root, "release-x", "mission.yaml"),
      "kind: mission\nmetadata:\n  id: release-x\n  status: active\nproofPolicy:\n  judges:\n    - qa@test\ncomposition:\n  slices:\n    - ref: slices/01-thing/slice.yaml\n      order: 1\n      active: true\n",
    );
    fs.writeFileSync(path.join(sliceDir, "slice.yaml"), "metadata:\n  id: 01-thing\n");

    failReaddir.path = judgmentsDir;
    try {
      const res = await appWith(root).request("/api/scopes?mission=release-x");
      expect(res.status).toBe(200);
      const body = await res.json() as {
        readiness: { state: string; slices: Array<{ readiness: { state: string; issues: string[] } }> };
      };
      expect(body.readiness.state).toBe("unknown");
      expect(body.readiness.slices[0]!.readiness.state).toBe("unknown");
      expect(body.readiness.slices[0]!.readiness.issues.join(" ")).toContain("EACCES");
    } finally {
      failReaddir.path = null;
    }
  });
});

// #3093 — the fleet Projects view's route: the LOCAL leg is the same counts projection the
// local list serves (one source of truth), and registry failures are stated, never hidden.
describe("GET /api/scopes/fleet — local leg + registry honesty", () => {
  let root: string;
  beforeEach(() => { root = scaffold(); reads.length = 0; });

  it("serves the local counts rows stamped with the local host, alongside every host's status", async () => {
    const body = await (await appWith(root, { registry: { ok: true, registry: { hosts: [] } } }).request("/api/scopes/fleet")).json() as {
      missions: Array<{ hostId: string; mission: string; slices: Array<Record<string, unknown>> }>;
      hosts: Array<{ hostId: string; status: string; observedAt: string; lastSuccessAt: string | null }>;
      registry: { state: string };
    };
    expect(body.registry).toEqual({ state: "read" });
    // The local row set is exactly what ?counts=1 serves: identity + status from the node file.
    const releaseX = byName(body.missions, "mission", "release-x");
    expect(byName(releaseX.slices, "dirName", "01-thing")).toMatchObject({ id: "OPR.01-thing", status: "spec", stage: "building" });
    expect(body.missions.map((m) => [m.mission, m.slices.length]).sort()).toEqual([["release-x", 2], ["release-y", 1]]);
    expect(new Set(body.missions.map((m) => m.hostId)).size).toBe(1);
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ hostId: body.missions[0]!.hostId, status: "ok" });
    expect(body.hosts[0]!.lastSuccessAt).toBe(body.hosts[0]!.observedAt);
  });

  it("an unreadable registry keeps the local rows and says why no remote rows are shown", async () => {
    const body = await (await appWith(root, { registry: { ok: false, error: "hosts.yaml unreadable" } }).request("/api/scopes/fleet")).json() as {
      missions: unknown[]; registry: { state: string; error?: string };
    };
    expect(body.registry).toEqual({ state: "unreadable", error: "hosts.yaml unreadable" });
    expect(body.missions.length).toBe(2); // release-x, release-y — local rows intact
  });

  it("COLLIDING native ids from a remote host stay distinct rows, host-attributed", async () => {
    const remote = {
      ok: true,
      registry: { hosts: [{ id: "host-b", transport: "http" as const, url: "http://host-b:7433" }] },
    };
    // The remote serves the SAME mission/slice names as the local root.
    const fetchImpl = (async () => Response.json({
      missions: [{ mission: "release-x", slices: [{ dirName: "01-thing", id: "OPR.01-thing", displayName: "01-thing", status: "spec", stage: "building", locks: { spec: null, delivery: null } }] }],
      project: null,
    })) as typeof fetch;
    const body = await (await appWith(root, { registry: remote, fetchImpl }).request("/api/scopes/fleet")).json() as {
      missions: Array<{ hostId: string; mission: string; slices: Array<{ dirName: string; hostId: string }> }>;
      hosts: Array<{ hostId: string; status: string }>;
    };
    const releaseX = body.missions.filter((m) => m.mission === "release-x");
    expect(releaseX).toHaveLength(2); // local host + host-b, never merged
    expect(new Set(releaseX.map((m) => m.hostId)).size).toBe(2);
    expect(releaseX.map((m) => m.hostId)).toContain("host-b");
    expect(byName(releaseX, "hostId", "host-b").slices[0]).toMatchObject({ dirName: "01-thing", hostId: "host-b" });
    expect(body.hosts.find((h) => h.hostId === "host-b")?.status).toBe("ok");
  });

  it("an operator-only machine with NO local missions root still shows the remote hosts, local leg labelled", async () => {
    const remote = { ok: true, registry: { hosts: [{ id: "host-b", transport: "http" as const, url: "http://host-b:7433" }] } };
    const fetchImpl = (async () => Response.json({
      missions: [{ mission: "release-x", slices: [{ dirName: "01-thing", id: "OPR.01-thing", displayName: "01-thing", status: "spec", stage: "building", locks: { spec: null, delivery: null } }] }],
      project: null,
    })) as typeof fetch;
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("sliceIndexer" as never, { isReady: () => false, slicesRoot: "" } as never);
      c.set("hostRegistryLoader" as never, () => remote);
      c.set("remoteFetchImpl" as never, fetchImpl);
      await next();
    });
    app.route("/api/scopes", scopesRoutes());
    const res = await app.request("/api/scopes/fleet");
    expect(res.status).toBe(200); // the old shape 503'd here, hiding every remote host
    const body = await res.json() as {
      missions: Array<{ hostId: string }>;
      hosts: Array<{ hostId: string; status: string; error?: string }>;
    };
    expect(body.missions.map((m) => m.hostId)).toEqual(["host-b"]);
    const local = body.hosts.find((h) => h.hostId !== "host-b")!;
    expect(local.status).toBe("unavailable");
    expect(local.error).toContain("no local missions root");
    expect(body.hosts.find((h) => h.hostId === "host-b")!.status).toBe("ok");
  });

  it("a failed local directory read (EACCES) reports the local leg as its own error, not a healthy empty host", async () => {
    failReaddir.path = root;
    try {
      const remote = { ok: true, registry: { hosts: [{ id: "host-b", transport: "http" as const, url: "http://host-b:7433" }] } };
      const fetchImpl = (async () => Response.json({ missions: [], project: null })) as typeof fetch;
      const body = await (await appWith(root, { registry: remote, fetchImpl }).request("/api/scopes/fleet")).json() as {
        missions: unknown[];
        hosts: Array<{ hostId: string; status: string; error?: string }>;
      };
      expect(body.missions).toEqual([]);
      const local = body.hosts.find((h) => h.hostId !== "host-b")!;
      expect(local.status).toBe("unavailable");
      expect(local.error).toContain("EACCES");
      expect(body.hosts.find((h) => h.hostId === "host-b")!.status).toBe("ok");
    } finally {
      failReaddir.path = null;
    }
  });

  it("a dangling symlink beside a real mission is skipped; the mission is listed and the leg reads ok", async () => {
    fs.symlinkSync(path.join(root, "nowhere-at-all"), path.join(root, "dangling"));
    const body = await (await appWith(root, { registry: { ok: true, registry: { hosts: [] } } }).request("/api/scopes/fleet")).json() as {
      missions: Array<{ mission: string }>;
      hosts: Array<{ status: string; error?: string }>;
    };
    expect(body.missions.map((m) => m.mission).sort()).toEqual(["release-x", "release-y"]);
    expect(body.hosts[0]).toMatchObject({ status: "ok" });
    expect(body.hosts[0]!.error).toBeUndefined();
  });

  it("a really empty, readable local root still reads ok", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-empty-"));
    const body = await (await appWith(empty, { registry: { ok: true, registry: { hosts: [] } } }).request("/api/scopes/fleet")).json() as {
      missions: unknown[];
      hosts: Array<{ hostId: string; status: string; error?: string }>;
    };
    expect(body.missions).toEqual([]);
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ status: "ok" });
    expect(body.hosts[0]!.error).toBeUndefined();
  });
});

