// Core's resolved SDLC selection on the scopes read: the resolver workflow guidance uses, without a workflow instance.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { stringify } from "yaml";
import { scopesRoutes } from "../src/routes/scopes.js";
import { readWorkflowGuidance } from "../src/domain/workflow-guidance.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";

let root: string, app: Hono, library: ContextPackLibraryService | undefined;
const file = (name: string, value: unknown) => {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof value === "string" ? value : stringify(value));
};
const spec = (id: string) => `---\nid: ${id}\nstatus: active\n---\n# ${id}\n\n## Intent\n\nShip ${id}.\n`;
const catalogText = "# Method\n\n## Components\n\n" + ["journey.choose", "journey.probe", "depth.look-below", "build.minimal-gap"]
  .map(id => `### ${id}\n\nHow to do ${id}.\n`).join("\n");
const at = (...parts: string[]) => path.join(root, ...parts);
const projectDefaults = {
  catalog: { address: "method.md#components" },
  components: [{ id: "journey.choose", owner: "planner" }, { id: "build.minimal-gap", owner: "builder" }],
  edges: [{ from: "journey.choose", to: "build.minimal-gap" }],
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-selection-")));
  file(at("workspace.yaml"), "projects:\n  - id: app\n    root: app\n  - id: lab\n    root: lab\n  - id: inner\n    root: app/inner\n");
  // app: project defaults and the catalog they name.
  file(at("app/project.yaml"), { metadata: { id: "app" }, sdlc: projectDefaults });
  file(at("app/method.md"), catalogText);
  file(at("app/SPEC.md"), spec("app"));
  file(at("app/missions/m1/SPEC.md"), spec("m1"));
  file(at("app/missions/m1/mission.yaml"), { kind: "mission", metadata: { name: "m1" } });
  file(at("app/missions/m1/slices/01-probe/SPEC.md"), spec("01-probe"));
  file(at("app/missions/m1/slices/01-probe/slice.yaml"), { kind: "slice", sdlc: {
    components: [{ id: "journey.probe", owner: "qa" }, { id: "depth.look-below", owner: "builder", admission: "evidence-gated" }],
    edges: [{ from: "journey.probe", to: "depth.look-below", when: "public failure needs causal discrimination" }] } });
  file(at("app/missions/m1/slices/02-plain/SPEC.md"), spec("02-plain"));
  file(at("app/missions/m1/slices/03-bad/SPEC.md"), spec("03-bad"));
  file(at("app/missions/m1/slices/03-bad/slice.yaml"), { kind: "slice", sdlc: { components: "not-a-list" } });
  // m2: the mission replaces the components (dropping the project's edges) and inherits the catalog; a slice adds edges only.
  file(at("app/missions/m2/SPEC.md"), spec("m2"));
  file(at("app/missions/m2/mission.yaml"), { kind: "mission", sdlc: { components: [{ id: "journey.choose" }, { id: "build.minimal-gap", owner: "builder" }] } });
  file(at("app/missions/m2/slices/01-edges/SPEC.md"), spec("01-edges"));
  file(at("app/missions/m2/slices/01-edges/slice.yaml"), { kind: "slice", sdlc: { edges: [{ from: "build.minimal-gap", to: "journey.choose", when: "rework" }] } });
  // lab: nothing selected anywhere.
  file(at("lab/project.yaml"), { metadata: { id: "lab" } });
  file(at("lab/SPEC.md"), spec("lab"));
  file(at("lab/missions/m1/SPEC.md"), spec("lab-m1"));
  file(at("lab/missions/m1/mission.yaml"), { kind: "mission", metadata: { name: "m1" } });
  file(at("lab/missions/m1/slices/01-x/SPEC.md"), spec("01-x"));
  // inner: a catalog project inside app's folder with no project.yaml of its own.
  file(at("app/inner/SPEC.md"), spec("inner"));
  file(at("app/inner/missions/m1/SPEC.md"), spec("inner-m1"));
  file(at("app/inner/missions/m1/slices/01-y/SPEC.md"), spec("01-y"));
  library = undefined;
  app = new Hono();
  app.use("*", async (c, next) => {
    c.set("settingsStore" as never, { resolveOne: (key: string) => ({ value: key === "workspace.root" ? root : at("workspace.yaml") }) });
    c.set("contextPackLibrary" as never, library);
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

async function get(url: string) { const r = await app.request(url); return { status: r.status, body: await r.json() as any }; }
const row = (body: any, dir: string) => body.slices.find((s: any) => s.dirName === dir);
const projectCatalog = () => ({ address: "method.md#components", level: "project", source: at("app/project.yaml"), path: at("app/method.md") });

describe("scopes read: Core's resolved SDLC selection", () => {
  it("gives a mission and a slice that declare nothing the project's selection, with the project as the catalog's source", async () => {
    const { status, body } = await get("/api/scopes?project=app&mission=m1&selection=1");
    expect(status).toBe(200);
    expect(body.selection).toEqual({
      status: "selected", level: "project", source: at("app/project.yaml"),
      components: projectDefaults.components, edges: projectDefaults.edges, catalog: projectCatalog(),
      sources: [{ kind: "project", path: at("app/project.yaml") }, { kind: "mission", path: at("app/missions/m1/mission.yaml") }],
      unknowns: [], basis: `Components from project (${at("app/project.yaml")}); catalog from project (${at("app/project.yaml")}).`,
    });
    const plain = row(body, "02-plain").selection;
    expect(plain).toMatchObject({ status: "selected", level: "project", source: at("app/project.yaml"), components: projectDefaults.components,
      edges: projectDefaults.edges, catalog: projectCatalog(), unknowns: [] });
    expect(plain.sources.map((s: any) => s.kind)).toEqual(["project", "mission"]);
  });

  it("lets a slice replace the components and edges while keeping the catalog's declaring source", async () => {
    const { body } = await get("/api/scopes?project=app&mission=m1&selection=1");
    expect(row(body, "01-probe").selection).toEqual({
      status: "selected", level: "slice", source: at("app/missions/m1/slices/01-probe/slice.yaml"),
      components: [{ id: "journey.probe", owner: "qa" }, { id: "depth.look-below", owner: "builder", admission: "evidence-gated" }],
      edges: [{ from: "journey.probe", to: "depth.look-below", when: "public failure needs causal discrimination" }],
      catalog: projectCatalog(),
      sources: [{ kind: "project", path: at("app/project.yaml") }, { kind: "mission", path: at("app/missions/m1/mission.yaml") },
        { kind: "slice", path: at("app/missions/m1/slices/01-probe/slice.yaml") }],
      unknowns: [], basis: `Components from slice (${at("app/missions/m1/slices/01-probe/slice.yaml")}); catalog from project (${at("app/project.yaml")}).`,
    });
  });

  it("lets a mission replace the project's components without their edges, and a slice's edges apply over the mission's components", async () => {
    const { body } = await get("/api/scopes?project=app&mission=m2&selection=1");
    expect(body.selection).toMatchObject({ status: "selected", level: "mission", source: at("app/missions/m2/mission.yaml"),
      components: [{ id: "journey.choose" }, { id: "build.minimal-gap", owner: "builder" }], edges: [], catalog: projectCatalog() });
    const edges = row(body, "01-edges").selection;
    expect(edges).toMatchObject({ status: "selected", level: "mission", source: at("app/missions/m2/mission.yaml"),
      components: [{ id: "journey.choose" }, { id: "build.minimal-gap", owner: "builder" }],
      edges: [{ from: "build.minimal-gap", to: "journey.choose", when: "rework" }], catalog: projectCatalog() });
    expect(edges.basis).toContain(`edges from slice (${at("app/missions/m2/slices/01-edges/slice.yaml")})`);
    // A narrower catalog moves the declaring source with it; root and the resolved file are reported as authored.
    execFileSync("git", ["init", at("app")], { stdio: "ignore" });
    file(at("app/missions/m2/slices/01-edges/slice.yaml"), { kind: "slice", sdlc: { catalog: { root: "repository", address: "method.md#components" } } });
    expect((await get("/api/scopes?project=app&mission=m2&selection=1")).body.slices[0].selection.catalog).toEqual({
      address: "method.md#components", root: "repository", level: "slice", source: at("app/missions/m2/slices/01-edges/slice.yaml"), path: at("app/method.md") });
  });

  it("reads a chain with no sdlc as Part A, without needing or inventing a catalog", async () => {
    const { status, body } = await get("/api/scopes?project=lab&mission=m1&selection=1");
    expect(status).toBe(200);
    for (const selection of [body.selection, row(body, "01-x").selection]) {
      expect(selection).toMatchObject({ status: "part-a", level: null, source: null, components: [], edges: [], catalog: null, unknowns: [] });
      expect(selection.basis).toContain("Part A");
    }
    expect(body.selection.sources).toEqual([{ kind: "project", path: at("lab/project.yaml") }, { kind: "mission", path: at("lab/missions/m1/mission.yaml") }]);
  });

  it("reads malformed, missing and unresolved selection as unknown, never Part A, and keeps the rest of the row", async () => {
    const { body } = await get("/api/scopes?project=app&mission=m1&selection=1&detail=1");
    const bad = row(body, "03-bad");
    expect(bad.intent).toBe("Ship 03-bad.");
    expect(bad.selection).toMatchObject({ status: "unknown", level: "slice", source: at("app/missions/m1/slices/03-bad/slice.yaml"),
      components: [], edges: [], catalog: { level: "project", source: at("app/project.yaml"), path: null } });
    expect(bad.selection.unknowns.join()).toContain("sdlc.components: expected a list");
    expect(bad.selection.basis).toMatch(/^Not resolved: /);
    // A valid selection whose catalog file is missing stays readable, labelled unknown.
    file(at("app/missions/m1/mission.yaml"), { kind: "mission", sdlc: { catalog: { address: "absent.md#components" }, components: [{ id: "journey.choose" }] } });
    let read = (await get("/api/scopes?project=app&mission=m1&selection=1")).body;
    expect(read.selection).toMatchObject({ status: "unknown", level: "mission", components: [{ id: "journey.choose" }],
      catalog: { address: "absent.md#components", level: "mission", source: at("app/missions/m1/mission.yaml"), path: null } });
    expect(read.selection.unknowns.join()).toContain("SDLC catalog unavailable");
    // A component the catalog doesn't name.
    file(at("app/missions/m1/mission.yaml"), { kind: "mission", sdlc: { components: [{ id: "absent.step" }] } });
    read = (await get("/api/scopes?project=app&mission=m1&selection=1")).body;
    expect(read.selection).toMatchObject({ status: "unknown", level: "mission", components: [{ id: "absent.step" }], catalog: projectCatalog() });
    expect(read.selection.unknowns.join()).toContain("component absent.step missing or ambiguous");
    // An explicit selection with no catalog anywhere: no default catalog is chosen.
    file(at("lab/missions/m1/mission.yaml"), { kind: "mission", sdlc: { components: [{ id: "journey.choose" }] } });
    read = (await get("/api/scopes?project=lab&mission=m1&selection=1")).body;
    expect(read.selection).toMatchObject({ status: "unknown", level: "mission", catalog: null });
    expect(read.selection.unknowns.join()).toContain("no fallback catalog");
    // An unparsable manifest and a referenced manifest that is missing.
    file(at("lab/missions/m1/mission.yaml"), "sdlc:\n  components: [unclosed\n");
    read = (await get("/api/scopes?project=lab&mission=m1&selection=1")).body;
    expect(read.selection.status).toBe("unknown");
    expect(row(read, "01-x").selection.status).toBe("unknown");
    fs.rmSync(at("lab/missions/m1/mission.yaml"));
    fs.symlinkSync(at("lab/missions/m1/gone.yaml"), at("lab/missions/m1/slices/01-x/slice.yaml"));
    read = (await get("/api/scopes?project=lab&mission=m1&selection=1")).body;
    expect(read.selection.status).toBe("part-a");
    expect(row(read, "01-x").selection.status).toBe("unknown");
    expect(row(read, "01-x").selection.unknowns.join()).toContain("01-x/slice.yaml");
  });

  it("reads an unresolved project as unknown when no project is selected and none is found above the mission", async () => {
    const loose = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-loose-")));
    try {
      file(path.join(loose, "missions/m1/SPEC.md"), spec("m1"));
      file(path.join(loose, "missions/m1/slices/01-z/SPEC.md"), spec("01-z"));
      const indexed = new Hono();
      indexed.use("*", async (c, next) => { c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: path.join(loose, "missions") }); await next(); });
      indexed.route("/api/scopes", scopesRoutes());
      const body = await (await indexed.request("/api/scopes?mission=m1&selection=1")).json() as any;
      expect(body.selection).toMatchObject({ status: "unknown", level: null, components: [] });
      expect(body.selection.unknowns[0]).toContain("Project unresolved");
      expect(body.slices[0].selection.status).toBe("unknown");
    } finally { fs.rmSync(loose, { recursive: true, force: true }); }
  });

  it("reads each project's own project.yaml, never an ancestor's", async () => {
    const app1 = (await get("/api/scopes?project=app&mission=m1&selection=1")).body.selection;
    const lab = (await get("/api/scopes?project=lab&mission=m1&selection=1")).body.selection;
    expect(app1.status).toBe("selected"); expect(lab.status).toBe("part-a");
    // inner sits inside app's folder but has no project.yaml: app's defaults are another project's.
    const inner = (await get("/api/scopes?project=inner&mission=m1&selection=1")).body;
    expect(inner.selection).toMatchObject({ status: "part-a", sources: [] });
    expect(row(inner, "01-y").selection.status).toBe("part-a");
    expect((await get("/api/scopes?project=nope&mission=m1&selection=1")).status).toBe(409);
  });

  it("is opt-in: the plain, counts and slice reads are unchanged without selection=1", async () => {
    for (const query of ["mission=m1", "mission=m1&counts=1", "mission=m1&detail=1"]) {
      const plain = (await get(`/api/scopes?project=app&${query}`)).body;
      const selected = (await get(`/api/scopes?project=app&${query}&selection=1`)).body;
      expect(JSON.stringify(plain)).not.toContain("\"selection\"");
      const { selection: _mission, ...rest } = selected;
      expect({ ...rest, slices: rest.slices.map(({ selection: _slice, ...s }: any) => s) }).toEqual(plain);
      expect(selected.slices.every((s: any) => s.selection)).toBe(true);
    }
    const all = (await get("/api/scopes?project=app&selection=1")).body;
    expect(all.missions.find((m: any) => m.mission === "m2").selection.level).toBe("mission");
    const slice = await get("/api/scopes/slice?project=app&mission=m1&slice=01-probe&selection=1");
    expect(slice.body.selection.level).toBe("slice");
    expect((await get("/api/scopes/slice?project=app&mission=m1&slice=01-probe")).body.selection).toBeUndefined();
  });

  it("resolves a context-pack catalog address through the daemon's library", async () => {
    const pack = at("packs/editorial");
    file(path.join(pack, "manifest.yaml"), { name: "Editorial", version: 1, taxonomy: "world", files: [{ path: "method.md", role: "teaching" }] });
    file(path.join(pack, "method.md"), catalogText);
    library = new ContextPackLibraryService({ roots: [{ path: at("packs"), sourceType: "user_file" }] });
    expect(library.scan().errors).toEqual([]);
    file(at("app/missions/m1/mission.yaml"), { kind: "mission", sdlc: { catalog: { address: "editorial/method.md#components" } } });
    const selection = (await get("/api/scopes?project=app&mission=m1&selection=1")).body.selection;
    expect(selection).toMatchObject({ status: "selected", level: "project",
      catalog: { address: "editorial/method.md#components", level: "mission", source: at("app/missions/m1/mission.yaml"), path: path.join(pack, "method.md") } });
  });

  it("matches workflow guidance's selection on the same fixture", async () => {
    const cases: Array<[string, string, string | null]> = [["app", "m1", null], ["app", "m1", "01-probe"], ["app", "m1", "02-plain"], ["app", "m1", "03-bad"],
      ["app", "m2", null], ["app", "m2", "01-edges"], ["lab", "m1", null], ["lab", "m1", "01-x"]];
    for (const [project, mission, slice] of cases) {
      const body = (await get(`/api/scopes?project=${project}&mission=${mission}&selection=1`)).body;
      const read = slice ? row(body, slice).selection : body.selection;
      const refs = [at(project, "project.yaml"), at(project, "missions", mission, "mission.yaml"),
        ...(slice && fs.existsSync(at(project, "missions", mission, "slices", slice, "slice.yaml")) ? [at(project, "missions", mission, "slices", slice, "slice.yaml")] : [])];
      const guidance = readWorkflowGuidance({ instanceId: "wf", contextRefs: refs, full: true });
      const label = `${project}/${mission}/${slice ?? "-"}`;
      expect({ label, status: read.status }).toEqual({ label, status: { selected: "selected", unselected: "part-a", unknown: "unknown" }[guidance.state] });
      expect(read.source).toBe(guidance.selectionSource);
      expect(read.catalog?.source ?? null).toBe(guidance.catalogSource);
      expect(read.sources).toEqual(guidance.sources.map(({ kind, path }) => ({ kind, path })));
      if (read.status !== "unknown") {
        expect(read.components).toEqual(guidance.components ?? []);
        expect(read.edges).toEqual(guidance.edges ?? []);
        expect(read.catalog?.path ?? null).toBe(guidance.catalogPath);
        expect(read.unknowns).toEqual(guidance.unknowns);
      } else expect(guidance.unknowns).toEqual(expect.arrayContaining(read.unknowns));
    }
  });

  it("creates no file and needs no workflow instance", async () => {
    const snapshot = () => {
      const files: string[] = [];
      const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(path.relative(root, p) + " " + fs.statSync(p).mtimeMs + " " + createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
      } };
      walk(root); return files.sort();
    };
    const before = snapshot();
    for (const url of ["/api/scopes?project=app&selection=1", "/api/scopes?project=app&mission=m1&selection=1&detail=1",
      "/api/scopes?project=lab&mission=m1&selection=1&counts=1", "/api/scopes/slice?project=app&mission=m1&slice=01-probe&selection=1"]) {
      expect((await get(url)).status).toBe(200);
    }
    expect(snapshot()).toEqual(before);
  });
});
