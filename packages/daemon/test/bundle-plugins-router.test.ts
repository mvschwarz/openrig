import { describe, it, expect, beforeEach, afterEach } from "vitest";
import nodePath from "node:path";
import realFs from "node:fs";
import os from "node:os";
import { routePlugins, type PluginsRouterFsOps, type RoutePluginsInput } from "../src/domain/bundle-plugins-router.js";

// Item 6 / slice-05 Checkpoint 7.3c: bundle-plugins-router pure-function tests.
// Banked both-sides trust-boundary lesson applied: source + target containment.

function mockFs(initial: { dirs?: string[]; files?: Record<string, string> } = {}): PluginsRouterFsOps & { _copyCalls: Array<{ src: string; dest: string }>; _mkdirpCalls: string[]; _dirs: Set<string> } {
  const dirs = new Set<string>(initial.dirs ?? []);
  const files = new Map<string, string>(Object.entries(initial.files ?? {}));
  const copyCalls: Array<{ src: string; dest: string }> = [];
  const mkdirpCalls: string[] = [];
  return {
    _copyCalls: copyCalls,
    _mkdirpCalls: mkdirpCalls,
    _dirs: dirs,
    exists: (p: string) => dirs.has(p) || files.has(p),
    isDirectory: (p: string) => dirs.has(p),
    mkdirp: (p: string) => { mkdirpCalls.push(p); dirs.add(p); },
    copyDir: (src: string, dest: string) => { copyCalls.push({ src, dest }); dirs.add(dest); },
    listFiles: (dir: string) => [...files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
    readFileBuffer: (p: string) => Buffer.from(files.get(p) ?? "", "utf-8"),
    statMode: () => 0o100644,
  };
}

const BUNDLE_ROOT = "/bundle/root";
const TARGET = "/operator/.openrig/plugins";

function makeInput(overrides?: Partial<RoutePluginsInput>): RoutePluginsInput {
  return {
    bundleRoot: BUNDLE_ROOT,
    declaredPlugins: [],
    targetPluginsDir: TARGET,
    ...overrides,
  };
}

describe("routePlugins", () => {
  // P1: empty plugin list
  it("empty declaredPlugins produces empty records but still mkdirp's target", () => {
    const fs = mockFs();
    const result = routePlugins(makeInput(), fs);
    expect(result.records).toEqual([]);
    expect(result.routedCount).toBe(0);
    expect(fs._mkdirpCalls).toContain(TARGET);
  });

  // P2: single plugin routes end-to-end
  it("routes one plugin: copyDir called from source to target/<id>", () => {
    const fs = mockFs({ dirs: [`${BUNDLE_ROOT}/plugins/gstack`] });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "gstack", source: { kind: "local", path: "plugins/gstack" } }],
      }),
      fs,
    );
    expect(result.routedCount).toBe(1);
    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.installedAt).toBe(`${TARGET}/gstack`);
    expect(fs._copyCalls).toHaveLength(1);
    expect(fs._copyCalls[0]).toEqual({
      src: `${BUNDLE_ROOT}/plugins/gstack`,
      dest: `${TARGET}/gstack`,
    });
  });

  // P3: multiple plugins
  it("routes multiple plugins each landing at target/<id>", () => {
    const fs = mockFs({ dirs: [`${BUNDLE_ROOT}/plugins/a`, `${BUNDLE_ROOT}/plugins/b`] });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [
          { id: "a", source: { kind: "local", path: "plugins/a" } },
          { id: "b", source: { kind: "local", path: "plugins/b" } },
        ],
      }),
      fs,
    );
    expect(result.routedCount).toBe(2);
    expect(fs._copyCalls).toHaveLength(2);
  });

  // P4: missing source skipped honestly
  it("missing source plugin is skipped with status=missing", () => {
    const fs = mockFs(); // no dirs
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "absent", source: { kind: "local", path: "plugins/absent" } }],
      }),
      fs,
    );
    expect(result.routedCount).toBe(0);
    expect(result.records[0]!.status).toBe("missing");
    expect(fs._copyCalls).toHaveLength(0);
  });

  // P5: source path is a file (not a directory) is rejected
  it("source path that is a file (not directory) produces status=not_directory", () => {
    const fs = mockFs({ files: { [`${BUNDLE_ROOT}/plugins/notadir.txt`]: "content" } });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "x", source: { kind: "local", path: "plugins/notadir.txt" } }],
      }),
      fs,
    );
    expect(result.records[0]!.status).toBe("not_directory");
    expect(fs._copyCalls).toHaveLength(0);
  });

  // P6: SOURCE-side path escaping bundle workspace rejected
  it("source path escaping bundle workspace produces status=unsafe (source containment)", () => {
    const fs = mockFs();
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "x", source: { kind: "local", path: "../escape" } }],
      }),
      fs,
    );
    expect(result.records[0]!.status).toBe("unsafe");
    expect(result.records[0]!.detail).toContain("escapes bundle workspace");
    expect(fs._copyCalls).toHaveLength(0);
  });

  // P7: TARGET-side containment — plugin id that resolves outside target rejected
  // (banked both-sides-trust-boundary lesson applied)
  it("plugin id with traversal escapes target plugins library — status=unsafe (target containment)", () => {
    const fs = mockFs({ dirs: [`${BUNDLE_ROOT}/plugins/legitsource`] });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "../escape-id", source: { kind: "local", path: "plugins/legitsource" } }],
      }),
      fs,
    );
    expect(result.records[0]!.status).toBe("unsafe");
    expect(result.records[0]!.detail).toContain("resolve outside target plugins library");
    expect(fs._copyCalls).toHaveLength(0);
  });

  // P8: invalid plugin entry (missing id or wrong source.kind) rejected
  it("plugin reference with non-local source.kind rejected", () => {
    const fs = mockFs({ dirs: [`${BUNDLE_ROOT}/plugins/x`] });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [{ id: "x", source: { kind: "remote" as "local", path: "plugins/x" } }],
      }),
      fs,
    );
    expect(result.records[0]!.status).toBe("unsafe");
    expect(result.records[0]!.detail).toContain("source.kind must be 'local'");
    expect(fs._copyCalls).toHaveLength(0);
  });

  // P9: mixed list — routed + missing + unsafe + not_directory aggregate
  it("mixed plugin list aggregates by status correctly", () => {
    const fs = mockFs({
      dirs: [`${BUNDLE_ROOT}/plugins/ok`],
      files: { [`${BUNDLE_ROOT}/plugins/file.txt`]: "x" },
    });
    const result = routePlugins(
      makeInput({
        declaredPlugins: [
          { id: "good", source: { kind: "local", path: "plugins/ok" } },
          { id: "absent", source: { kind: "local", path: "plugins/missing" } },
          { id: "escapes", source: { kind: "local", path: "../escape" } },
          { id: "filething", source: { kind: "local", path: "plugins/file.txt" } },
        ],
      }),
      fs,
    );
    expect(result.records).toHaveLength(4);
    expect(result.routedCount).toBe(1);
    expect(result.rejectedCount).toBe(3);
    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[1]!.status).toBe("missing");
    expect(result.records[2]!.status).toBe("unsafe");
    expect(result.records[3]!.status).toBe("not_directory");
  });
});

// A bundle's plugins[] names a destination in the operator's library. Today's install merges into an
// installed plugin: same-named files are replaced, files only the installed copy has stay. What the
// records did not say was which files moved, so the install looked the same whether it changed one
// file or none. These tests pin the per-file report, and the byte-identical copy that writes nothing.
describe("bundle-plugins-router — reports which installed plugin files an install changed", () => {
  let root: string;
  let bundleRoot: string;
  let targetDir: string;

  beforeEach(() => {
    root = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "bundle-plugins-changed-"));
    bundleRoot = nodePath.join(root, "bundle");
    targetDir = nodePath.join(root, "plugins");
  });

  afterEach(() => {
    realFs.rmSync(root, { recursive: true, force: true });
  });

  function write(base: string, rel: string, content: string): void {
    const full = nodePath.join(base, rel);
    realFs.mkdirSync(nodePath.dirname(full), { recursive: true });
    realFs.writeFileSync(full, content);
  }

  function realFsOps(record?: { copies: string[] }): PluginsRouterFsOps {
    const listFiles = (dir: string): string[] => {
      const out: string[] = [];
      const walk = (d: string, prefix: string): void => {
        for (const entry of realFs.readdirSync(d, { withFileTypes: true })) {
          const rel = prefix ? nodePath.join(prefix, entry.name) : entry.name;
          if (entry.isDirectory()) walk(nodePath.join(d, entry.name), rel);
          else out.push(rel);
        }
      };
      walk(dir, "");
      return out;
    };
    return {
      exists: (p) => realFs.existsSync(p),
      isDirectory: (p) => { try { return realFs.statSync(p).isDirectory(); } catch { return false; } },
      mkdirp: (p) => { realFs.mkdirSync(p, { recursive: true }); },
      copyDir: (s, d) => { record?.copies.push(d); realFs.cpSync(s, d, { recursive: true }); },
      listFiles,
      readFileBuffer: (p) => realFs.readFileSync(p),
      statMode: (p) => realFs.statSync(p).mode,
    };
  }

  it("replaces a changed file, names it, and leaves a file only the install has", () => {
    write(bundleRoot, "plugins/or1/core.js", "bundle version");
    write(targetDir, "or1/core.js", "installed version");
    write(targetDir, "or1/local-notes.md", "mine");

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or1", source: { kind: "local", path: "plugins/or1" } }], targetPluginsDir: targetDir },
      realFsOps(),
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles).toEqual(["core.js"]);
    expect(realFs.readFileSync(nodePath.join(targetDir, "or1/core.js"), "utf-8")).toBe("bundle version");
    expect(realFs.readFileSync(nodePath.join(targetDir, "or1/local-notes.md"), "utf-8")).toBe("mine");
  });

  it("names every source file the directory copy writes, including unchanged ones", () => {
    write(bundleRoot, "plugins/or1/a.js", "same bytes");
    write(bundleRoot, "plugins/or1/b.js", "bundle version");
    write(targetDir, "or1/a.js", "same bytes");
    write(targetDir, "or1/b.js", "installed version");

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or1", source: { kind: "local", path: "plugins/or1" } }], targetPluginsDir: targetDir },
      realFsOps(),
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles!.sort()).toEqual(["a.js", "b.js"]);
  });

  it("does not skip the copy when the installed file's permissions differ", () => {
    write(bundleRoot, "plugins/or1/run.sh", "#!/bin/sh\n");
    write(targetDir, "or1/run.sh", "#!/bin/sh\n");
    const copies: string[] = [];
    const modes = new Map<string, number>([
      [nodePath.join(bundleRoot, "plugins/or1/run.sh"), 0o100755],
      [nodePath.join(targetDir, "or1/run.sh"), 0o100644],
    ]);

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or1", source: { kind: "local", path: "plugins/or1" } }], targetPluginsDir: targetDir },
      { ...realFsOps({ copies }), statMode: (p) => modes.get(p) ?? 0o100644 },
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles).toEqual(["run.sh"]);
    expect(copies).toHaveLength(1);
  });

  it("skips the copy when bytes and permissions both match", () => {
    write(bundleRoot, "plugins/or1/run.sh", "#!/bin/sh\n");
    write(targetDir, "or1/run.sh", "#!/bin/sh\n");
    const copies: string[] = [];

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or1", source: { kind: "local", path: "plugins/or1" } }], targetPluginsDir: targetDir },
      { ...realFsOps({ copies }), statMode: () => 0o100755 },
    );

    expect(result.records[0]!.status).toBe("already_installed");
    expect(copies).toEqual([]);
  });

  it("replaces an installed file the process cannot read instead of aborting the kind", () => {
    write(bundleRoot, "plugins/or1/core.js", "bundle version");
    write(targetDir, "or1/core.js", "installed version");
    write(bundleRoot, "plugins/or2/core.js", "second plugin");
    const unreadable = nodePath.join(targetDir, "or1/core.js");
    const fsOps = realFsOps();
    const readGuard: PluginsRouterFsOps = {
      ...fsOps,
      readFileBuffer: (p) => {
        if (p === unreadable) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return fsOps.readFileBuffer(p);
      },
    };

    const result = routePlugins(
      {
        bundleRoot,
        declaredPlugins: [
          { id: "or1", source: { kind: "local", path: "plugins/or1" } },
          { id: "or2", source: { kind: "local", path: "plugins/or2" } },
        ],
        targetPluginsDir: targetDir,
      },
      readGuard,
    );

    expect(result.records.map((r) => r.status)).toEqual(["routed", "routed"]);
    expect(result.records[0]!.changedFiles).toEqual(["core.js"]);
    expect(realFs.readFileSync(unreadable, "utf-8")).toBe("bundle version");
    expect(realFs.readFileSync(nodePath.join(targetDir, "or2/core.js"), "utf-8")).toBe("second plugin");
  });

  it("writes nothing and says already_installed when every file already matches", () => {
    write(bundleRoot, "plugins/or1/core.js", "same bytes");
    write(targetDir, "or1/core.js", "same bytes");
    const copies: string[] = [];

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or1", source: { kind: "local", path: "plugins/or1" } }], targetPluginsDir: targetDir },
      realFsOps({ copies }),
    );

    expect(result.records[0]!.status).toBe("already_installed");
    expect(result.records[0]!.changedFiles).toEqual([]);
    expect(copies).toEqual([]);
  });

  it("routes a plugin the library does not have and names every file", () => {
    write(bundleRoot, "plugins/or2/core.js", "new");
    write(bundleRoot, "plugins/or2/hooks/on.js", "hook");

    const result = routePlugins(
      { bundleRoot, declaredPlugins: [{ id: "or2", source: { kind: "local", path: "plugins/or2" } }], targetPluginsDir: targetDir },
      realFsOps(),
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles!.sort()).toEqual(["core.js", nodePath.join("hooks", "on.js")]);
    expect(realFs.readFileSync(nodePath.join(targetDir, "or2/core.js"), "utf-8")).toBe("new");
  });
});
