// SCOPES VIEW routes — wired through a Hono app with a fixture slices root.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scopesRoutes } from "../src/routes/scopes.js";

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-rt-"));
  const sliceDir = path.join(root, "release-x", "slices", "01-thing");
  fs.mkdirSync(path.join(sliceDir, "proof"), { recursive: true });
  fs.writeFileSync(path.join(sliceDir, "README.md"), `---
id: OPR.X.1
status: spec
stage: building
approved-spec-by: pm@x
approved-spec-at: 2026-08-06T10:00:00.000Z
---

# Slice 01 — thing

## Intent

Do the thing.

## Mini-requirements

1. It works.

## Proof contract

- [ ] Works — captured.
- [ ] Survives restart — captured.
`);
  fs.writeFileSync(path.join(sliceDir, "proof", "qa.md"), `---
artifact_type: qa
verdict: PASS
evidences:
  - "1"
---
x`);
  fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "narrative only");
  return root;
}

function appWith(root: string, registry?: unknown): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: root } as never);
    if (registry) c.set("hostRegistryLoader" as never, () => registry);
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
  return app;
}

describe("scopes routes", () => {
  it("overview + detail + narrative serve store-direct", async () => {
    const root = scaffold();
    const app = appWith(root);
    const overview = await (await app.request("/api/scopes")).json() as { missions: Array<{ mission: string; slices: Array<{ proof: { paired: number; total: number } }> }> };
    expect(overview.missions[0]!.mission).toBe("release-x");
    expect(overview.missions[0]!.slices[0]!.proof).toEqual({ paired: 1, total: 2 });
    const detail = await (await app.request("/api/scopes/slice?mission=release-x&slice=01-thing")).json() as { intent: string; proofContract: Array<{ paired: boolean }> };
    expect(detail.intent).toBe("Do the thing.");
    expect(detail.proofContract.map((p) => p.paired)).toEqual([true, false]);
    const narrative = await (await app.request("/api/scopes/narrative?mission=release-x&slice=01-thing")).json() as { content: string };
    expect(narrative.content).toBe("narrative only");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects mission and slice path traversal when ?project is omitted while keeping valid names and 404s", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-trav-"));
    const root = path.join(parent, "missions");
    const outside = path.join(parent, "outside");
    try {
      const longSlice = `01-${"a".repeat(135)}`;
      const sliceDir = path.join(root, "release-x", "slices", "01-thing");
      const longSliceDir = path.join(root, "release-x", "slices", longSlice);
      const noNarrativeDir = path.join(root, "release-x", "slices", "02-no-progress");
      const danglingNarrativeDir = path.join(root, "release-x", "slices", "03-dangling-progress");
      for (const dir of [sliceDir, longSliceDir, noNarrativeDir, danglingNarrativeDir]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.md"), "# Slice\n\n## Intent\n\nSafe.\n");
      }
      fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "safe narrative");
      fs.writeFileSync(path.join(longSliceDir, "PROGRESS.md"), "long narrative");
      fs.symlinkSync(path.join(danglingNarrativeDir, "missing-progress.md"), path.join(danglingNarrativeDir, "PROGRESS.md"));

      fs.mkdirSync(path.join(outside, "slices", "secret"), { recursive: true });
      fs.writeFileSync(path.join(outside, "README.md"), "# Outside\n\n## Intent\n\nTOP_SECRET_SLICE\n");
      fs.writeFileSync(path.join(outside, "PROGRESS.md"), "TOP_SECRET_NARRATIVE");
      fs.writeFileSync(path.join(outside, "slices", "secret", "README.md"), "# Secret\n\n## Intent\n\nTOP_SECRET_MISSION\n");

      const app = appWith(root);

      const missionTrav = await app.request("/api/scopes?mission=..%2Foutside");
      expect(missionTrav.status).toBe(400);
      expect(await missionTrav.json()).toEqual({ error: "invalid_mission" });

      const missionDots = await app.request("/api/scopes?mission=..");
      expect(missionDots.status).toBe(400);
      expect(await missionDots.json()).toEqual({ error: "invalid_mission" });

      const sliceMissionTrav = await app.request("/api/scopes/slice?mission=..&slice=..%2Foutside");
      expect(sliceMissionTrav.status).toBe(400);
      expect(await sliceMissionTrav.json()).toEqual({ error: "invalid_mission" });

      const sliceTrav = await app.request("/api/scopes/slice?mission=release-x&slice=..%2F..%2F..%2Foutside");
      expect(sliceTrav.status).toBe(400);
      expect(await sliceTrav.json()).toEqual({ error: "invalid_slice" });

      const narrativeMissionTrav = await app.request("/api/scopes/narrative?mission=..&slice=..%2Foutside");
      expect(narrativeMissionTrav.status).toBe(400);
      expect(await narrativeMissionTrav.json()).toEqual({ error: "invalid_mission" });

      const narrativeTrav = await app.request("/api/scopes/narrative?mission=release-x&slice=..%2F..%2F..%2Foutside");
      expect(narrativeTrav.status).toBe(400);
      expect(await narrativeTrav.json()).toEqual({ error: "invalid_slice" });

      // Valid >128-char slice names advertised by list/fleet still open on /slice and /narrative.
      const longDetail = await app.request(`/api/scopes/slice?mission=release-x&slice=${encodeURIComponent(longSlice)}`);
      expect(longDetail.status).toBe(200);
      expect((await longDetail.json() as { dirName: string }).dirName).toBe(longSlice);
      const longNarr = await app.request(`/api/scopes/narrative?mission=release-x&slice=${encodeURIComponent(longSlice)}`);
      expect(longNarr.status).toBe(200);
      expect((await longNarr.json() as { content: string }).content).toBe("long narrative");

      // Missing targets and missing/dangling in-root narratives preserve 404 semantics.
      expect((await app.request("/api/scopes?mission=no-such-mission")).status).toBe(404);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=no-such-slice")).status).toBe(404);
      expect((await app.request("/api/scopes/narrative?mission=release-x&slice=no-such-slice")).status).toBe(404);
      expect((await app.request("/api/scopes/narrative?mission=release-x&slice=02-no-progress")).status).toBe(404);
      expect((await app.request("/api/scopes/narrative?mission=release-x&slice=03-dangling-progress")).status).toBe(404);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it("blocks symlink and frontmatter escapes across projection, readiness, counts, fleet and narrative when ?project is omitted", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-sym-"));
    const root = path.join(parent, "missions");
    const outside = path.join(parent, "outside");
    try {
      fs.mkdirSync(path.join(outside, "slices", "secret"), { recursive: true });
      fs.writeFileSync(path.join(outside, "README.md"), "# Secret\n\n## Intent\n\nTOP_SECRET_SYMLINK\n");
      fs.writeFileSync(path.join(outside, "PROGRESS.md"), "TOP_SECRET_PROGRESS");
      fs.writeFileSync(path.join(outside, "qa.md"), "---\nartifact_type: qa\nverdict: TOP_SECRET_VERDICT\nevidences:\n  - \"1\"\nmedia:\n  - TOP_SECRET_MEDIA\n---\nsecret\n");
      fs.writeFileSync(path.join(outside, "prd.md"), "# PRD\n\n## Proof contract\n\n- [ ] TOP_SECRET_CONTRACT\n");
      fs.writeFileSync(path.join(outside, "mission.yaml"), "metadata:\n  status: TOP_SECRET_STATUS\nslices: []\n");
      fs.writeFileSync(path.join(outside, "slices", "secret", "README.md"), "# Secret\n\n## Intent\n\nTOP_SECRET_MISSION\n");

      const sliceDir = path.join(root, "release-x", "slices", "01-thing");
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(path.join(sliceDir, "README.md"), "# Slice 01\n\n## Intent\n\nSafe.\n");
      fs.symlinkSync(path.join(outside, "PROGRESS.md"), path.join(sliceDir, "PROGRESS.md"));

      // Counts/fleet isolation: healthy SPEC.md succeeds even if proof/ or lower-priority README.md escapes.
      const healthySpecSlice = path.join(root, "release-x", "slices", "01b-spec-wins");
      fs.mkdirSync(healthySpecSlice, { recursive: true });
      fs.writeFileSync(path.join(healthySpecSlice, "SPEC.md"), "---\nid: OPR.SPEC.1\nstatus: active\nstage: building\n---\n\n# Spec Wins\n\n## Intent\n\nHealthy.\n");
      fs.symlinkSync(path.join(outside, "README.md"), path.join(healthySpecSlice, "README.md"));
      fs.symlinkSync(outside, path.join(healthySpecSlice, "proof"), "dir");

      // Escaping mission, slice, node file, proof/*.md, IMPLEMENTATION-PRD.md, locked-artifacts path, and mission.yaml.
      fs.symlinkSync(outside, path.join(root, "linked-mission"), "dir");
      fs.symlinkSync(outside, path.join(root, "release-x", "slices", "linked-slice"), "dir");

      const nodeEscapeSlice = path.join(root, "release-x", "slices", "02-node-link");
      fs.mkdirSync(nodeEscapeSlice, { recursive: true });
      fs.symlinkSync(path.join(outside, "README.md"), path.join(nodeEscapeSlice, "README.md"));

      const proofFileEscapeSlice = path.join(root, "release-x", "slices", "03-proof-file-link");
      fs.mkdirSync(path.join(proofFileEscapeSlice, "proof"), { recursive: true });
      fs.writeFileSync(path.join(proofFileEscapeSlice, "README.md"), "# Proof link\n\n## Proof contract\n\n- [ ] Item 1.\n");
      fs.symlinkSync(path.join(outside, "qa.md"), path.join(proofFileEscapeSlice, "proof", "qa.md"));

      const prdEscapeSlice = path.join(root, "release-x", "slices", "04-prd-link");
      fs.mkdirSync(prdEscapeSlice, { recursive: true });
      fs.writeFileSync(path.join(prdEscapeSlice, "README.md"), "# PRD link\n\n## Intent\n\nCheck.\n");
      fs.symlinkSync(path.join(outside, "prd.md"), path.join(prdEscapeSlice, "IMPLEMENTATION-PRD.md"));

      const lockedEscapeSlice = path.join(root, "release-x", "slices", "05-locked-traversal");
      fs.mkdirSync(lockedEscapeSlice, { recursive: true });
      fs.writeFileSync(
        path.join(lockedEscapeSlice, "SPEC.md"),
        "---\nid: OPR.LOCK.1\nlocked-artifacts:\n  - kind: spec\n    path: ../../../../outside/README.md\n---\n\n# Locked\n",
      );

      const lockedSymlinkSlice = path.join(root, "release-x", "slices", "05b-locked-symlink");
      fs.mkdirSync(lockedSymlinkSlice, { recursive: true });
      fs.writeFileSync(
        path.join(lockedSymlinkSlice, "SPEC.md"),
        "---\nid: OPR.LOCK.2\nlocked-artifacts:\n  - kind: spec\n    path: linked-spec.md\n---\n\n# Locked Link\n",
      );
      fs.symlinkSync(path.join(outside, "README.md"), path.join(lockedSymlinkSlice, "linked-spec.md"));

      // Escaping mission.yaml for readMissionReadiness.
      const missionYamlEscapeDir = path.join(root, "release-yaml", "slices", "01-ok");
      fs.mkdirSync(missionYamlEscapeDir, { recursive: true });
      fs.writeFileSync(path.join(missionYamlEscapeDir, "SPEC.md"), "# OK\n");
      fs.symlinkSync(path.join(outside, "mission.yaml"), path.join(root, "release-yaml", "mission.yaml"));

      const app = appWith(root, { ok: true, registry: { hosts: [] } });

      expect((await app.request("/api/scopes?mission=linked-mission")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=linked-slice")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=02-node-link")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=03-proof-file-link")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=04-prd-link")).status).toBe(400);
      const lockedTravRes = await app.request("/api/scopes/slice?mission=release-x&slice=05-locked-traversal");
      expect(lockedTravRes.status).toBe(200);
      expect((await lockedTravRes.json() as { specShaShort: string | null }).specShaShort).toBeNull();
      expect((await app.request("/api/scopes/slice?mission=release-x&slice=05b-locked-symlink")).status).toBe(400);
      expect((await app.request("/api/scopes/narrative?mission=release-x&slice=01-thing")).status).toBe(400);

      // Mission readiness must not read an escaping mission.yaml symlink.
      const yamlRes = await app.request("/api/scopes?mission=release-yaml");
      expect(yamlRes.status).toBe(200);
      const yamlBody = await yamlRes.json() as { readiness: { state: string; historicalStatus: string | null; issues: string[] } };
      expect(yamlBody.readiness.historicalStatus).toBeNull();
      expect(yamlBody.readiness.state).toBe("unknown");
      expect(yamlBody.readiness.issues.join(" ")).toContain("outside missions root");

      // Unfiltered detail list leaks nothing from outside.
      const listRes = await app.request("/api/scopes?detail=1");
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).not.toContain("TOP_SECRET_");

      // Counts and fleet read only each slice's winning node file and isolate escaping entries.
      for (const url of ["/api/scopes?counts=1", "/api/scopes/fleet"]) {
        const res = await app.request(url);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("TOP_SECRET_");
        const body = JSON.parse(text) as {
          missions: Array<{ mission: string; error?: string; slices: Array<{ dirName: string; id: string | null; error?: string }> }>;
        };
        expect(body.missions.find((m) => m.mission === "linked-mission")?.error).toContain("outside missions root");
        const rx = body.missions.find((m) => m.mission === "release-x")!;
        expect(rx.slices.find((s) => s.dirName === "01b-spec-wins")).toMatchObject({ id: "OPR.SPEC.1" });
        expect(rx.slices.find((s) => s.dirName === "01b-spec-wins")?.error).toBeUndefined();
        expect(rx.slices.find((s) => s.dirName === "linked-slice")?.error).toContain("outside missions root");
        expect(rx.slices.find((s) => s.dirName === "02-node-link")?.error).toContain("outside missions root");
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it("keeps ancestor project.yaml discovery working for unscoped readiness and selection", async () => {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scopes-anc-")));
    const root = path.join(project, "missions");
    try {
      fs.writeFileSync(path.join(project, "project.yaml"), "metadata:\n  id: anc\nproofPolicy:\n  judges:\n    - qa@test\n");
      const sliceDir = path.join(root, "m1", "slices", "01-a");
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(
        path.join(sliceDir, "SPEC.md"),
        "---\nlocked-artifacts:\n  - kind: spec\n    path: ../../../../project.yaml\n---\n\n# Slice A\n\n## Proof contract\n\n- [ ] Verified.\n",
      );
      // In-root symlink whose target has a different filename still resolves as mission.yaml under ?selection=1.
      fs.writeFileSync(path.join(root, "m1", "shared-mission.yaml"), "kind: mission\n");
      fs.symlinkSync(path.join(root, "m1", "shared-mission.yaml"), path.join(root, "m1", "mission.yaml"));

      const app = appWith(root);
      const res = await app.request("/api/scopes/slice?mission=m1&slice=01-a&selection=1");
      expect(res.status).toBe(200);
      const body = await res.json() as {
        specShaShort: string | null;
        readiness: { policy: { judges: string[] } | null };
        selection: { sources: Array<{ kind: string; path: string }>; unknowns: string[] };
      };
      // locked-artifacts cannot hash ancestor project.yaml outside the slice directory.
      expect(body.specShaShort).toBeNull();
      expect(body.readiness.policy?.judges).toEqual(["qa@test"]);
      expect(body.selection.unknowns).toEqual([]);
      expect(body.selection.sources).toEqual([
        { kind: "project", path: path.join(project, "project.yaml") },
        { kind: "mission", path: path.join(root, "m1", "mission.yaml") },
      ]);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
