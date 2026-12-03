// Test suite for plugin-primitive Phase 3a slice 3.2 Phase 2 — PluginVendorService
// (vendoring + auto-fetch with 404-tolerant fallback).
//
// Per IMPL-PRD §2.5 + DESIGN.md §5.5 + orch-lead 2026-05-10:
//   - vendored copy seeds an absent install; manifest version decides upgrades
//   - auto-fetch tolerates 404 + falls back to vendored
//   - repo (github.com/mvschwarz/openrig-plugins) currently empty (LICENSE only)
//   - 5s network timeout per IMPL-PRD §2.5
//   - silent fallback on any failure
//
// Service responsibilities (HG-2.3, HG-2.4, HG-2.5):
//   1. ensureVendored(): copy from packages/daemon/assets/plugins/<name>/
//      to ~/.openrig/plugins/<name>/ when absent or strictly newer
//   2. attemptAutoFetch(): try fetch from github.com/mvschwarz/openrig-plugins;
//      tolerate 404/network/timeout; log outcome; never throw
//   3. ensureLatest(): orchestrates ensureVendored + attemptAutoFetch

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PluginVendorService } from "../src/domain/plugin-vendor-service.js";

// Injectable fs ops for test mock
function mockFs(initialFiles?: Record<string, string>) {
  const bytes: Record<string, string> = Object.fromEntries(Object.entries(initialFiles ?? {}).map(([file, contents]) => [path.resolve(file), contents]));
  // Tests may inspect/mutate the same virtual file through either spelling.
  const store = new Proxy(bytes, {
    get: (target, key) => typeof key === "string" ? target[path.resolve(key)] : Reflect.get(target, key),
    set: (target, key, value) => { target[path.resolve(String(key))] = value; return true; },
    has: (target, key) => path.resolve(String(key)) in target,
    deleteProperty: (target, key) => delete target[path.resolve(String(key))],
  });
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    copyFileExclusive: (src: string, dest: string) => {
      if (dest in store) throw Error(`Recovery path exists: ${dest}`);
      store[dest] = store[src]!;
    },
    exists: (p: string) => p in store || Object.keys(store).some((k) => k.startsWith(path.resolve(p) + path.sep)),
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(path.resolve(dir) + path.sep)).map((k) => path.relative(path.resolve(dir), k)),
    rmrf: (p: string) => {
      for (const k of Object.keys(store)) {
        if (k === path.resolve(p) || k.startsWith(path.resolve(p) + path.sep)) delete store[k];
      }
    },
    _store: store,
  };
}

const VENDORED_OPENRIG_CORE = {
  "/asset-root/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
  "/asset-root/openrig-core/.codex-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0","description":"v"}',
  "/asset-root/openrig-core/skills/openrig-skills/SKILL.md": "# openrig-skills index",
  "/asset-root/openrig-core/skills/openrig-user/SKILL.md": "# openrig-user vendored",
  "/asset-root/openrig-core/hooks/claude.json": '{"hooks":{}}',
};

describe("PluginVendorService — vendoring (HG-2.3)", () => {
  it("ensureVendored copies vendored asset tree to user plugin dir on first launch", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json"]).toBe('{"name":"openrig-core","version":"0.1.0"}');
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.codex-plugin/plugin.json"]).toBe('{"name":"openrig-core","version":"0.1.0","description":"v"}');
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/skills/openrig-user/SKILL.md"]).toBe("# openrig-user vendored");
    expect(JSON.parse(fs._store["/home/test/.openrig/plugins/openrig-core/hooks/claude.json"]!)).toEqual({ hooks: {} });
  });

  it("ensureVendored is idempotent — re-running with same content does not re-write (hash-skip)", async () => {
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
      "/home/test/.openrig/plugins/openrig-core/.codex-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0","description":"v"}',
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md": "# openrig-skills index",
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-user/SKILL.md": "# openrig-user vendored",
      "/home/test/.openrig/plugins/openrig-core/hooks/claude.json": '{"hooks":{}}',
    });
    const writeCounts: Record<string, number> = {};
    const origWrite = fs.writeFile;
    fs.writeFile = (p: string, c: string) => { writeCounts[p] = (writeCounts[p] ?? 0) + 1; origWrite(p, c); };

    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    // Hash-match → no writes
    expect(Object.values(writeCounts).reduce((a, b) => a + b, 0)).toBe(0);
  });

  it("does not let an older bundled plugin overwrite a newer installed plugin", async () => {
    const installedSkill = "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md";
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0"}',
      [installedSkill]: "# newer installed canon",
    });
    const logger = vi.fn();
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger,
    });

    await svc.ensureVendored("openrig-core");

    expect(fs._store[installedSkill]).toBe("# newer installed canon");
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json"]).toContain('"0.2.0"');
    expect(logger).toHaveBeenCalledWith(expect.stringMatching(/not newer.*unchanged/i));
  });

  it("does not replace different installed bytes at the same plugin version", async () => {
    const installedSkill = "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md";
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
      [installedSkill]: "# same-version installed authority",
    });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    expect(fs._store[installedSkill]).toBe("# same-version installed authority");
  });

  it("keeps an old same-version core plugin's relay and manifest without inventing diagnostic delivery", async () => {
    const asset = (rel: string) => readFileSync(new URL(`../assets/plugins/openrig-core/${rel}`, import.meta.url), "utf8");
    const currentHooks = asset("hooks/claude.json");
    const oldManifest = JSON.parse(currentHooks);
    delete oldManifest.hooks.PermissionRequest;
    const oldHooks = JSON.stringify(oldManifest);
    const fs = mockFs({
      "/asset-root/openrig-core/.claude-plugin/plugin.json": asset(".claude-plugin/plugin.json"),
      "/asset-root/openrig-core/.codex-plugin/plugin.json": asset(".codex-plugin/plugin.json"),
      "/asset-root/openrig-core/hooks/claude.json": currentHooks,
      "/asset-root/openrig-core/hooks/scripts/activity-relay.cjs": asset("hooks/scripts/activity-relay.cjs"),
      "/asset-root/openrig-core/hooks/scripts/permission-stop-descriptor.cjs": asset("hooks/scripts/permission-stop-descriptor.cjs"),
      "/fixture/plugins/openrig-core/.claude-plugin/plugin.json": asset(".claude-plugin/plugin.json"),
      "/fixture/plugins/openrig-core/hooks/claude.json": oldHooks,
      "/fixture/plugins/openrig-core/hooks/scripts/activity-relay.cjs": "// installed old relay",
    });
    const httpClient = vi.fn();
    await new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/fixture/plugins", fs, httpClient }).ensureVendored("openrig-core");
    expect(fs._store["/fixture/plugins/openrig-core/hooks/claude.json"]).toBe(oldHooks);
    expect(fs._store["/fixture/plugins/openrig-core/hooks/scripts/activity-relay.cjs"]).toBe("// installed old relay");
    expect(fs.exists("/fixture/plugins/openrig-core/hooks/scripts/permission-stop-descriptor.cjs")).toBe(false);
    expect(httpClient).not.toHaveBeenCalled();
  });

  it("upgrades an older installed plugin only when the bundled manifest version is newer", async () => {
    const source = {
      ...VENDORED_OPENRIG_CORE,
      "/asset-root/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0"}',
      "/asset-root/openrig-core/.codex-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0"}',
      "/asset-root/openrig-core/skills/openrig-skills/SKILL.md": "# bundled 0.2.0",
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md": "# installed 0.1.0",
    };
    const fs = mockFs(source);
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    expect(fs._store["/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md"]).toBe("# bundled 0.2.0");
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json"]).toContain('"0.2.0"');
  });

  // The openrig plugin carries the CLI's release version from 0.7.13, so an install still at its earlier 0.1.0 refreshes;
  // a daemon run from development source (still 0.1.0) leaves a newer released install as it is.
  it("refreshes an openrig plugin installed at 0.1.0 to a release-stamped 0.7.13, backing up what it replaces, and never downgrades", async () => {
    const manifest = (version: string) => `{"name":"openrig","version":"${version}"}`;
    const bundled = (version: string, skill: string) => ({
      "/asset-root/openrig/.claude-plugin/plugin.json": manifest(version),
      "/asset-root/openrig/.codex-plugin/plugin.json": manifest(version),
      "/asset-root/openrig/skills/working-with-an-openrig-team/SKILL.md": skill,
    });
    const installedSkill = "/fixture/home/.openrig/plugins/openrig/skills/working-with-an-openrig-team/SKILL.md";
    const installedManifest = "/fixture/home/.openrig/plugins/openrig/.claude-plugin/plugin.json";
    const service = (fs: ReturnType<typeof mockFs>) => new PluginVendorService({ vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/fixture/home/.openrig/plugins", fs, httpClient: vi.fn(), logger: vi.fn() });

    const older = mockFs({ ...bundled("0.7.13", "# released 0.7.13"), [installedManifest]: manifest("0.1.0"), [installedSkill]: "# installed 0.1.0" });
    await service(older).ensureVendored("openrig");
    expect(older._store[installedSkill]).toBe("# released 0.7.13");
    expect(older._store[installedManifest]).toBe(manifest("0.7.13"));
    const backups = Object.entries(older._store).filter(([file]) => file.startsWith(path.resolve("/fixture/home/.openrig/backups/managed-refresh") + path.sep));
    expect(backups.map(([file, text]) => [path.basename(file), text])).toEqual(expect.arrayContaining([["SKILL.md", "# installed 0.1.0"]]));

    const devSource = mockFs({ ...bundled("0.1.0", "# development source"), [installedManifest]: manifest("0.7.13"), [installedSkill]: "# released 0.7.13" });
    await service(devSource).ensureVendored("openrig");
    expect(devSource._store[installedSkill]).toBe("# released 0.7.13");
    expect(devSource._store[installedManifest]).toBe(manifest("0.7.13"));

    // An openrig install with no version manifest was put there another way: left as it is, with no version invented.
    const unversioned = mockFs({ ...bundled("0.7.13", "# released 0.7.13"), [installedSkill]: "# a person's own openrig copy" });
    const before = { ...unversioned._store };
    const logger = vi.fn();
    await new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/fixture/home/.openrig/plugins", fs: unversioned,
      httpClient: vi.fn(), logger }).ensureVendored("openrig");
    expect(unversioned._store).toEqual(before);
    expect(unversioned.exists(installedManifest)).toBe(false);
    expect(unversioned.exists("/fixture/home/.openrig/plugins/openrig/.codex-plugin/plugin.json")).toBe(false);
    expect(logger).toHaveBeenCalledWith(expect.stringMatching(/existing plugin 'openrig' has no version authority .*leaving it unchanged/));
  });

  it("the shipped core upgrades 0.1.5 installs to daemon-publication instructions", async () => {
    const source = "/asset-root/openrig-core";
    const target = "/home/test/.openrig/plugins/openrig-core";
    const skill = "skills/claude-compaction-restore/SKILL.md";
    const files = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", skill];
    const bundled = Object.fromEntries(files.map(rel => [
      `${source}/${rel}`,
      readFileSync(new URL(`../assets/plugins/openrig-core/${rel}`, import.meta.url), "utf8"),
    ]));
    const fs = mockFs({
      ...bundled,
      [`${target}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.5"}',
      [`${target}/.codex-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.5"}',
      [`${target}/${skill}`]: "Old instruction: atomically rename the map yourself.",
    });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root", userPluginsDir: "/home/test/.openrig/plugins",
      fs, httpClient: vi.fn(),
    });
    await svc.ensureVendored("openrig-core");
    for (const rel of files) expect(fs._store[`${target}/${rel}`]).toBe(bundled[`${source}/${rel}`]);
    expect(fs._store[`${target}/${skill}`]).toContain("The daemon publishes");
  });

  it.each(["0.1.32", "0.1.35"])("upgrades the %s core install with the native OMP refocus extension and helper", async installed => {
    const source = "/asset-root/openrig-core";
    const target = "/home/test/.openrig/plugins/openrig-core";
    const manifests = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "package.json"];
    const assets = ["omp/index.js", "hooks/scripts/refocus.cjs"];
    const bundle = [...manifests, ...assets].map(rel =>
      [source + "/" + rel, readFileSync(new URL("../assets/plugins/openrig-core/" + rel, import.meta.url), "utf8")]);
    const fs = mockFs({
      ...Object.fromEntries(bundle),
      ...Object.fromEntries(manifests.map(rel => [target + "/" + rel, JSON.stringify({ name: "openrig-core", version: installed })])),
      ...Object.fromEntries(assets.map(rel => [target + "/" + rel, "previous implementation"])),
    });
    const svc = new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/home/test/.openrig/plugins", fs, httpClient: vi.fn() });
    await svc.ensureVendored("openrig-core");
    const versions = manifests.map(rel => JSON.parse(fs._store[target + "/" + rel]!).version);
    expect(new Set(versions).size).toBe(1);
    expect(versions[0]).not.toBe(installed);
    for (const rel of assets) expect(fs._store[target + "/" + rel]).toBe(fs._store[source + "/" + rel]);
  });

  // #1077 — the relay forwards SessionStart's source, the occupant generation and the resume launch
  // marker. An install at the previous version must receive it rather than keep the old relay.
  it("the shipped core upgrades 0.1.8 installs to the relay that forwards resume launch evidence", async () => {
    const source = "/asset-root/openrig-core";
    const target = "/home/test/.openrig/plugins/openrig-core";
    const relay = "hooks/scripts/activity-relay.cjs";
    const files = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", relay];
    const bundled = Object.fromEntries(files.map(rel => [
      `${source}/${rel}`,
      readFileSync(new URL(`../assets/plugins/openrig-core/${rel}`, import.meta.url), "utf8"),
    ]));
    for (const manifest of files.slice(0, 2)) {
      expect(JSON.parse(bundled[`${source}/${manifest}`]!).version).not.toBe("0.1.8");
    }
    const fs = mockFs({
      ...bundled,
      [`${target}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.8"}',
      [`${target}/.codex-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.8"}',
      [`${target}/${relay}`]: "// 0.1.8 relay: session id only",
    });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root", userPluginsDir: "/home/test/.openrig/plugins",
      fs, httpClient: vi.fn(),
    });
    await svc.ensureVendored("openrig-core");
    for (const rel of files) expect(fs._store[`${target}/${rel}`]).toBe(bundled[`${source}/${rel}`]);
    expect(fs._store[`${target}/${relay}`]).toContain("OPENRIG_RESUME_LAUNCH");
  });

  it("ensureVendored skips silently when vendored asset doesn't exist (no source to copy)", async () => {
    const fs = mockFs({});
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await expect(svc.ensureVendored("nonexistent-plugin")).resolves.not.toThrow();
    expect(fs._store["/home/test/.openrig/plugins/nonexistent-plugin/anything"]).toBeUndefined();
  });

  it("projects a plugin seed skill into both harness-global skill roots", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");
    svc.ensureSkillGlobally("openrig-core", "openrig-skills", [
      "/home/test/.claude/skills",
      "/home/test/.agents/skills",
    ]);

    expect(fs._store["/home/test/.claude/skills/openrig-skills/SKILL.md"]).toBe("# openrig-skills index");
    expect(fs._store["/home/test/.agents/skills/openrig-skills/SKILL.md"]).toBe("# openrig-skills index");
  });

  it("does not overwrite a pre-existing unversioned global skill target", async () => {
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md": "# bundled older",
      "/home/test/.agents/skills/openrig-skills/SKILL.md": "# externally managed newer canon",
    });
    const logger = vi.fn();
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger,
    });

    svc.ensureSkillGlobally("openrig-core", "openrig-skills", ["/home/test/.agents/skills"]);

    expect(fs._store["/home/test/.agents/skills/openrig-skills/SKILL.md"]).toBe("# externally managed newer canon");
    expect(logger).toHaveBeenCalledWith(expect.stringMatching(/unversioned\/external authority.*unchanged/i));
  });

  it("projects globally only when the bundled plugin version is newer than the target marker", async () => {
    const marker = "/home/test/.agents/skills/openrig-skills/.openrig-vendor-version";
    const skill = "/home/test/.agents/skills/openrig-skills/SKILL.md";
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0"}',
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md": "# bundled 0.2.0",
      [marker]: "0.1.0\n",
      [skill]: "# projected 0.1.0",
    });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    svc.ensureSkillGlobally("openrig-core", "openrig-skills", ["/home/test/.agents/skills"]);

    expect(fs._store[skill]).toBe("# bundled 0.2.0");
    expect(fs._store[marker]).toBe("0.2.0\n");
  });

  it("does not overwrite an equal or newer globally projected skill", async () => {
    const marker = "/home/test/.agents/skills/openrig-skills/.openrig-vendor-version";
    const skill = "/home/test/.agents/skills/openrig-skills/SKILL.md";
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.1.0"}',
      "/home/test/.openrig/plugins/openrig-core/skills/openrig-skills/SKILL.md": "# bundled 0.1.0",
      [marker]: "0.2.0\n",
      [skill]: "# projected 0.2.0",
    });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    svc.ensureSkillGlobally("openrig-core", "openrig-skills", ["/home/test/.agents/skills"]);

    expect(fs._store[skill]).toBe("# projected 0.2.0");
    expect(fs._store[marker]).toBe("0.2.0\n");
  });

  it("fails loudly when the required global seed is missing from the vendored plugin", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");
    expect(() =>
      svc.ensureSkillGlobally("openrig-core", "missing-seed", [
        "/home/test/.claude/skills",
        "/home/test/.agents/skills",
      ]),
    ).toThrow(/missing-seed/);
  });

  // The person-facing rigs skill installs from its packaged folder under OpenRig's own version.
  const RIGS = "/pkg/daemon/assets/skills/rigs";
  const service = (fs: ReturnType<typeof mockFs>, logger = vi.fn()) => new PluginVendorService({
    vendoredAssetsDir: "/asset-root",
    userPluginsDir: "/home/test/.openrig/plugins",
    fs,
    httpClient: vi.fn().mockResolvedValue({ ok: false, status: 404 }),
    logger,
  });

  it("projects a skill folder under an explicit version and leaves a copy installed another way alone", () => {
    const fs = mockFs({
      [`${RIGS}/SKILL.md`]: "# rigs 0.6.7",
      "/home/test/.agents/skills/rigs/SKILL.md": "# rigs installed by skills.sh",
    });
    const logger = vi.fn();

    service(fs, logger).ensureSkillDirGlobally(RIGS, "rigs", "0.6.7", ["/home/test/.claude/skills", "/home/test/.agents/skills"]);

    expect(fs._store["/home/test/.claude/skills/rigs/SKILL.md"]).toBe("# rigs 0.6.7");
    expect(fs._store["/home/test/.claude/skills/rigs/.openrig-vendor-version"]).toBe("0.6.7\n");
    expect(fs._store["/home/test/.agents/skills/rigs/SKILL.md"]).toBe("# rigs installed by skills.sh");
    expect(fs._store["/home/test/.agents/skills/rigs/.openrig-vendor-version"]).toBeUndefined();
    expect(logger).toHaveBeenCalledWith(expect.stringMatching(/'rigs'.*unversioned\/external authority.*unchanged/i));
  });

  it("refreshes a projected skill folder on a newer version, keeps it on an equal one, and refuses a version that isn't x.y.z", () => {
    const marker = "/home/test/.claude/skills/rigs/.openrig-vendor-version";
    const skill = "/home/test/.claude/skills/rigs/SKILL.md";
    const fs = mockFs({ [`${RIGS}/SKILL.md`]: "# rigs 0.6.8", [marker]: "0.6.7\n", [skill]: "# rigs 0.6.7" });
    const svc = service(fs);

    svc.ensureSkillDirGlobally(RIGS, "rigs", "0.6.8", ["/home/test/.claude/skills"]);
    expect(fs._store[skill]).toBe("# rigs 0.6.8");
    expect(fs._store[marker]).toBe("0.6.8\n");

    fs._store[`${RIGS}/SKILL.md`] = "# rigs edited, same version";
    svc.ensureSkillDirGlobally(RIGS, "rigs", "0.6.8", ["/home/test/.claude/skills"]);
    expect(fs._store[skill]).toBe("# rigs 0.6.8");

    expect(() => svc.ensureSkillDirGlobally(RIGS, "rigs", "unknown", ["/home/test/.claude/skills"])).toThrow(/invalid version 'unknown'/);
    expect(fs._store[marker]).toBe("0.6.8\n");
  });

  it("fails loudly when a skill folder to project is missing", () => {
    expect(() => service(mockFs()).ensureSkillDirGlobally(RIGS, "rigs", "0.6.7", ["/home/test/.claude/skills"])).toThrow(/'rigs' is missing at/);
  });
});

describe("PluginVendorService — auto-fetch (HG-2.4 + HG-2.5)", () => {
  it("attemptAutoFetch tolerates 404 silently — does not throw, falls back to vendored (HG-2.5)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const logger = vi.fn();
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger,
    });

    await expect(svc.attemptAutoFetch("openrig-core")).resolves.not.toThrow();
    // Vendored copy still available (404-tolerant fallback contract)
    expect(fs._store["/asset-root/openrig-core/.claude-plugin/plugin.json"]).toBeDefined();
  });

  it("attemptAutoFetch tolerates network errors silently (DNS / connection refused / etc.)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockRejectedValue(new Error("ENOTFOUND github.com"));
    const logger = vi.fn();
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger,
    });

    await expect(svc.attemptAutoFetch("openrig-core")).resolves.not.toThrow();
  });

  it("attemptAutoFetch tolerates 5s timeout silently (slow network)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 100)));
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await expect(svc.attemptAutoFetch("openrig-core")).resolves.not.toThrow();
  });

  it("attemptAutoFetch logs outcome (success or fallback) for operator observability", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const logger = vi.fn();
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger,
    });

    await svc.attemptAutoFetch("openrig-core");

    // Some log call describing the outcome (404, fallback, etc.)
    expect(logger).toHaveBeenCalled();
    const allLogs = logger.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(allLogs).toMatch(/openrig-core|404|fallback|fetch/i);
  });

  it("attemptAutoFetch hits the github.com/mvschwarz/openrig-plugins URL (or release tarball pattern)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await svc.attemptAutoFetch("openrig-core");

    expect(httpClient).toHaveBeenCalled();
    const url = httpClient.mock.calls[0]?.[0] as string;
    expect(url).toMatch(/github\.com\/mvschwarz\/openrig-plugins|api\.github\.com.*mvschwarz\/openrig-plugins/);
  });

  it("attemptAutoFetch passes timeoutMs=5000 to httpClient (per IMPL-PRD §2.5 5s timeout)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await svc.attemptAutoFetch("openrig-core");

    expect(httpClient).toHaveBeenCalled();
    const opts = httpClient.mock.calls[0]?.[1] as { timeoutMs?: number } | undefined;
    expect(opts?.timeoutMs).toBe(5000);
  });

  it("attemptAutoFetch v0 success-path is probe-only — does NOT extract tarball or update vendored copy", async () => {
    // Per slice-3.2 v0 scope (per orch-lead 2026-05-10 + velocity-guard 60344b3 BLOCKING-CONCERN):
    //   - 404 is the expected normal-state response (repo currently empty per founder authorization)
    //   - Even on a 200 success, v0 does NOT extract or update — extraction/version-compare/update
    //     is explicitly scoped to slice 3.6 (marketplace-consumption phase)
    // This test pins the v0 contract so an accidental "implement extract" lands as a TDD-red
    // signal in slice 3.6 (where it's intentional) rather than silently in 3.2.
    const initialUserPlugin = "/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json";
    const initialContent = '{"name":"openrig-core","version":"0.1.0"}';
    const fs = mockFs({
      ...VENDORED_OPENRIG_CORE,
      [initialUserPlugin]: initialContent,
    });
    // Mock a successful 200 response (normally repo returns 404 today)
    const httpClient = vi.fn().mockResolvedValue({ ok: true, status: 200, body: "would-be-tarball-bytes" });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await svc.attemptAutoFetch("openrig-core");

    // User plugin content unchanged — v0 doesn't extract/install on 200
    expect(fs._store[initialUserPlugin]).toBe(initialContent);
    // No .version file written either
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.version"]).toBeUndefined();
  });
});

describe("PluginVendorService — ensureLatest orchestration", () => {
  it("ensureLatest calls ensureVendored first then attemptAutoFetch (vendored fallback ALWAYS available)", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await svc.ensureLatest("openrig-core");

    // Vendored copy lands first (so fallback is always there even if fetch fails)
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json"]).toBeDefined();
    // And fetch was attempted
    expect(httpClient).toHaveBeenCalled();
  });

  it("ensureLatest returns successfully even when fetch 404s + vendored exists", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const httpClient = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      httpClient,
      logger: vi.fn(),
    });

    await expect(svc.ensureLatest("openrig-core")).resolves.not.toThrow();
  });
});
