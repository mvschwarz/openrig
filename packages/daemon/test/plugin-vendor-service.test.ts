// Test suite for plugin-primitive Phase 3a slice 3.2 Phase 2 — PluginVendorService
// (local vendoring and global skill projection).
//
// Per IMPL-PRD §2.5 + DESIGN.md §5.5 + orch-lead 2026-05-10:
//   - vendored copy seeds an absent install; manifest version decides upgrades
//
// Service responsibilities (HG-2.3):
//   1. ensureVendored(): copy from packages/daemon/assets/plugins/<name>/
//      to ~/.openrig/plugins/<name>/ when absent or strictly newer

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PluginVendorService } from "../src/domain/plugin-vendor-service.js";

// Injectable fs ops for test mock
function mockFs(initialFiles?: Record<string, string>) {
  const store: Record<string, string> = { ...initialFiles };
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    copyFileExclusive: (src: string, dest: string) => {
      if (dest in store) throw Error(`Recovery path exists: ${dest}`);
      store[dest] = store[src]!;
    },
    exists: (p: string) => p in store || Object.keys(store).some((k) => k.startsWith(p + "/")),
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    rmrf: (p: string) => {
      for (const k of Object.keys(store)) {
        if (k === p || k.startsWith(p + "/")) delete store[k];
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
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.claude-plugin/plugin.json"]).toBe('{"name":"openrig-core","version":"0.1.0"}');
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/.codex-plugin/plugin.json"]).toBe('{"name":"openrig-core","version":"0.1.0","description":"v"}');
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/skills/openrig-user/SKILL.md"]).toBe("# openrig-user vendored");
    expect(fs._store["/home/test/.openrig/plugins/openrig-core/hooks/claude.json"]).toBe('{"hooks":{}}');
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
      logger: vi.fn(),
    });

    await svc.ensureVendored("openrig-core");

    // Hash-match → no writes in the copy; the record of what this version ships (outside the copy) is written once.
    expect(Object.keys(writeCounts).filter((p) => p.startsWith("/home/test/.openrig/plugins/"))).toEqual([]);
    expect(writeCounts).toEqual({ "/home/test/.openrig/plugin-vendor/openrig-core.files.json": 1 });
    // A second start writes nothing at all.
    for (const p of Object.keys(writeCounts)) delete writeCounts[p];
    await svc.ensureVendored("openrig-core");
    expect(writeCounts).toEqual({});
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
    await new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/fixture/plugins", fs }).ensureVendored("openrig-core");
    expect(fs._store["/fixture/plugins/openrig-core/hooks/claude.json"]).toBe(oldHooks);
    expect(fs._store["/fixture/plugins/openrig-core/hooks/scripts/activity-relay.cjs"]).toBe("// installed old relay");
    expect(fs.exists("/fixture/plugins/openrig-core/hooks/scripts/permission-stop-descriptor.cjs")).toBe(false);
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
      userPluginsDir: "/fixture/home/.openrig/plugins", fs, logger: vi.fn() });

    const older = mockFs({ ...bundled("0.7.13", "# released 0.7.13"), [installedManifest]: manifest("0.1.0"), [installedSkill]: "# installed 0.1.0" });
    await service(older).ensureVendored("openrig");
    expect(older._store[installedSkill]).toBe("# released 0.7.13");
    expect(older._store[installedManifest]).toBe(manifest("0.7.13"));
    const backups = Object.entries(older._store).filter(([path]) => path.startsWith("/fixture/home/.openrig/backups/managed-refresh/"));
    expect(backups.map(([path, text]) => [path.split("/").slice(-1)[0], text])).toEqual(expect.arrayContaining([["SKILL.md", "# installed 0.1.0"]]));

    const devSource = mockFs({ ...bundled("0.1.0", "# development source"), [installedManifest]: manifest("0.7.13"), [installedSkill]: "# released 0.7.13" });
    await service(devSource).ensureVendored("openrig");
    expect(devSource._store[installedSkill]).toBe("# released 0.7.13");
    expect(devSource._store[installedManifest]).toBe(manifest("0.7.13"));

    // An openrig install with no version manifest was put there another way: left as it is, with no version invented.
    const unversioned = mockFs({ ...bundled("0.7.13", "# released 0.7.13"), [installedSkill]: "# a person's own openrig copy" });
    const before = { ...unversioned._store };
    const logger = vi.fn();
    await new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/fixture/home/.openrig/plugins", fs: unversioned,
      logger }).ensureVendored("openrig");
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
      fs,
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
    const svc = new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/home/test/.openrig/plugins", fs });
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
      fs,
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
      logger: vi.fn(),
    });

    await expect(svc.ensureVendored("nonexistent-plugin")).resolves.not.toThrow();
    expect(fs._store["/home/test/.openrig/plugins/nonexistent-plugin/anything"]).toBeUndefined();
  });

  describe("skills.core_leave_out", () => {
  const TARGET = "/home/test/.openrig/plugins/openrig-core";
  const withMove = (fs: ReturnType<typeof mockFs>) => ({
    ...fs,
    rename: (from: string, to: string) => {
      for (const k of Object.keys(fs._store)) {
        if (k === from || k.startsWith(from + "/")) { fs._store[to + k.slice(from.length)] = fs._store[k]!; delete fs._store[k]; }
      }
    },
  });
  const service = (fs: ReturnType<typeof mockFs>, logger = vi.fn()) =>
    new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: "/home/test/.openrig/plugins", fs, logger });
  const kept = (fs: ReturnType<typeof mockFs>) =>
    Object.keys(fs._store).filter((k) => /^\/home\/test\/\.openrig\/backups\/managed-refresh\/[^/]+\/skills\//.test(k));

  it("a fresh copy never writes a listed skill and copies everything else", async () => {
    const fs = withMove(mockFs(VENDORED_OPENRIG_CORE));
    await service(fs).ensureVendored("openrig-core", ["openrig-user"]);
    expect(Object.keys(fs._store).filter((k) => k.startsWith(`${TARGET}/skills/openrig-user`))).toEqual([]);
    expect(fs._store[`${TARGET}/skills/openrig-skills/SKILL.md`]).toBe("# openrig-skills index");
    expect(fs._store[`${TARGET}/hooks/claude.json`]).toBe('{"hooks":{}}');
    expect(kept(fs)).toEqual([]);
  });

  it("a copy made before the list was set loses the skill at the next start, kept in backups; a later start changes nothing", async () => {
    const fs = withMove(mockFs(VENDORED_OPENRIG_CORE));
    await service(fs).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBe("# openrig-user vendored");
    const logger = vi.fn();
    await service(fs, logger).ensureVendored("openrig-core", ["openrig-user"]);
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBeUndefined();
    expect(kept(fs).map((k) => fs._store[k])).toEqual(["# openrig-user vendored"]);
    expect(logger.mock.calls.flat().join("\n")).toMatch(/left out skill 'openrig-user' \(skills\.core_leave_out\)/);
    const again = vi.fn();
    await service(fs, again).ensureVendored("openrig-core", ["openrig-user"]);
    expect(kept(fs)).toHaveLength(1);
    expect(again.mock.calls.flat().join("\n")).not.toMatch(/left out/);
  });

  it("an upgrade to a newer bundled version still leaves the listed skill out", async () => {
    const fs = withMove(mockFs({
      ...VENDORED_OPENRIG_CORE,
      "/asset-root/openrig-core/.claude-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0"}',
      "/asset-root/openrig-core/.codex-plugin/plugin.json": '{"name":"openrig-core","version":"0.2.0","description":"v"}',
      [`${TARGET}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.0"}',
      [`${TARGET}/skills/openrig-user/SKILL.md`]: "# openrig-user 0.1.0",
    }));
    await service(fs).ensureVendored("openrig-core", ["openrig-user"]);
    expect(JSON.parse(fs._store[`${TARGET}/.claude-plugin/plugin.json`]!).version).toBe("0.2.0");
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBeUndefined();
    expect(kept(fs).map((k) => fs._store[k])).toEqual(["# openrig-user 0.1.0"]);
  });

  it("only plain skill names act: anything else never moves a folder; spaces around a name are fine", async () => {
    const fs = withMove(mockFs(VENDORED_OPENRIG_CORE));
    await service(fs).ensureVendored("openrig-core");
    await service(fs).ensureVendored("openrig-core", ["../hooks", "", "skills/openrig-skills", " openrig-user "]);
    expect(fs._store[`${TARGET}/hooks/claude.json`]).toBe('{"hooks":{}}');
    expect(fs._store[`${TARGET}/skills/openrig-skills/SKILL.md`]).toBe("# openrig-skills index");
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBeUndefined();
  });

  it("a folder with no version authority is not Core's to change, and without a move the skill stays and the log says so", async () => {
    const foreign = withMove(mockFs({ [`${TARGET}/skills/openrig-user/SKILL.md`]: "# someone else's" }));
    await service(foreign).ensureVendored("openrig-core", ["openrig-user"]);
    expect(foreign._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBe("# someone else's");
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    await service(fs).ensureVendored("openrig-core");
    const logger = vi.fn();
    await service(fs, logger).ensureVendored("openrig-core", ["openrig-user"]);
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBe("# openrig-user vendored");
    expect(logger.mock.calls.flat().join("\n")).toMatch(/can't leave out openrig-user here/);
  });
  });

  it("projects a plugin seed skill into both harness-global skill roots", async () => {
    const fs = mockFs(VENDORED_OPENRIG_CORE);
    const svc = new PluginVendorService({
      vendoredAssetsDir: "/asset-root",
      userPluginsDir: "/home/test/.openrig/plugins",
      fs,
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

// An upgraded install stops loading the skills OpenRig retired. Each refresh records what Core ships at that version, outside the
// plugin folder; every start then moves out of the copy each file the bundled version no longer ships, but only Core's own unchanged
// files (bytes the record holds, or, for a copy made before the record, bytes some release shipped at that path). A person's change
// stays in place and is named. Moved files go to backups/managed-refresh/, like every file a refresh replaces.
describe("PluginVendorService — files OpenRig no longer ships", () => {
  const HOME = "/home/test/.openrig", TARGET = `${HOME}/plugins/openrig-core`, RECORD = `${HOME}/plugin-vendor/openrig-core.files.json`;
  const bundled = (version: string, extra: Record<string, string> = {}) => ({
    "/asset-root/openrig-core/.claude-plugin/plugin.json": `{"name":"openrig-core","version":"${version}"}`,
    "/asset-root/openrig-core/.codex-plugin/plugin.json": `{"name":"openrig-core","version":"${version}"}`,
    "/asset-root/openrig-core/skills/openrig-user/SKILL.md": `# openrig-user ${version}`,
    ...Object.fromEntries(Object.entries(extra).map(([rel, text]) => [`/asset-root/openrig-core/${rel}`, text])),
  });
  /** The daemon's next release: the bundle replaced by `next`. */
  const release = (fs: ReturnType<typeof moveFs>, next: Record<string, string>) => {
    for (const k of Object.keys(fs._store)) if (k.startsWith("/asset-root/")) delete fs._store[k];
    Object.assign(fs._store, next);
  };
  function moveFs(files: Record<string, string>) {
    const fs = mockFs(files);
    return Object.assign(fs, {
      rename: (from: string, to: string) => {
        for (const k of Object.keys(fs._store)) if (k === from || k.startsWith(from + "/")) { fs._store[to + k.slice(from.length)] = fs._store[k]!; delete fs._store[k]; }
      },
      rmdir: vi.fn(),
    });
  }
  const svc = (fs: ReturnType<typeof moveFs>, logger = vi.fn()) => new PluginVendorService({ vendoredAssetsDir: "/asset-root", userPluginsDir: `${HOME}/plugins`, fs, logger });
  const backedUp = (fs: ReturnType<typeof moveFs>) => Object.keys(fs._store).filter((k) => k.startsWith(`${HOME}/backups/managed-refresh/`))
    .map((k) => k.replace(/managed-refresh\/[^/]+\//, "managed-refresh/<id>/"));
  const said = (logger: ReturnType<typeof vi.fn>) => logger.mock.calls.flat().join("\n");
  const under = (fs: ReturnType<typeof moveFs>, dir: string) => Object.keys(fs._store).filter((k) => k.startsWith(`${dir}/`));

  it("a fresh install removes nothing, and records what it shipped outside the plugin folder", async () => {
    const fs = moveFs(bundled("0.1.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(under(fs, TARGET).map((k) => k.slice(TARGET.length + 1)).sort()).toEqual([".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "skills/openrig-user/SKILL.md"]);
    expect(backedUp(fs)).toEqual([]);
    const record = JSON.parse(fs._store[RECORD]!);
    expect(record.version).toBe("0.1.0");
    expect(Object.keys(record.files).sort()).toEqual([".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "skills/openrig-user/SKILL.md"]);
    expect(said(logger)).not.toMatch(/no longer ships/);
  });

  it("an upgrade moves a dropped skill Core wrote, unchanged, out of the copy into backups; a second start changes nothing", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator", "skills/openrig-operator/ref/a.md": "a" }));
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(under(fs, `${TARGET}/skills/openrig-operator`)).toEqual([]);
    expect(fs.rmdir).toHaveBeenCalledWith(`${TARGET}/skills/openrig-operator`);
    expect(backedUp(fs).filter((k) => k.includes("/openrig-operator/")).sort()).toEqual([
      `${HOME}/backups/managed-refresh/<id>/skills/openrig-operator/SKILL.md`, `${HOME}/backups/managed-refresh/<id>/skills/openrig-operator/ref/a.md`]);
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBe("# openrig-user 0.2.0");
    expect(said(logger)).toMatch(/'openrig-core' 0\.2\.0 no longer ships 2 file\(s\) here, unchanged since OpenRig wrote them: moved them to .*backups\/managed-refresh\/.*: skills\/openrig-operator\/SKILL\.md, skills\/openrig-operator\/ref\/a\.md/);
    expect(Object.keys(JSON.parse(fs._store[RECORD]!).files)).not.toContain("skills/openrig-operator/SKILL.md");
    const before = { ...fs._store }, again = vi.fn();
    await svc(fs, again).ensureVendored("openrig-core");
    expect(fs._store).toEqual(before);
    expect(said(again)).not.toMatch(/no longer ships/);
  });

  it("same version, same files as the copy: a start still removes Core's unchanged stale skill (no release bump needed)", async () => {
    const fs = moveFs({
      ...bundled("0.1.66", { "skills/openrig-skills/SKILL.md": "# index" }),
      "/plugin-history/openrig-core.shipped.json": JSON.stringify({ "skills/openrig-architect/SKILL.md": [hashOf("# architect")] }),
      // An install vendored long ago and upgraded since: today's version, plus a skill an old release shipped and later dropped.
      ...Object.fromEntries(Object.entries(bundled("0.1.66", { "skills/openrig-skills/SKILL.md": "# index" })).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])),
      [`${TARGET}/skills/openrig-architect/SKILL.md`]: "# architect",
    });
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-architect/SKILL.md`]).toBeUndefined();
    expect(backedUp(fs)).toEqual([`${HOME}/backups/managed-refresh/<id>/skills/openrig-architect/SKILL.md`]);
    expect(fs._store[`${TARGET}/skills/openrig-skills/SKILL.md`]).toBe("# index");
    expect(JSON.parse(fs._store[RECORD]!).version).toBe("0.1.66");
  });

  it("a dropped skill the person changed stays whole, in place, and the log names it", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator", "skills/openrig-operator/ref/a.md": "a" }));
    await svc(fs).ensureVendored("openrig-core");
    fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`] = "# operator, with my notes";
    release(fs, bundled("0.2.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBe("# operator, with my notes");
    expect(fs._store[`${TARGET}/skills/openrig-operator/ref/a.md`]).toBe("a");
    expect(backedUp(fs).filter((k) => k.includes("/openrig-operator/"))).toEqual([]);
    expect(said(logger)).toMatch(/'openrig-core' 0\.2\.0 no longer ships skill openrig-operator, but it holds a change of the person's \(skills\/openrig-operator\/SKILL\.md changed\); kept as it is at .*skills\/openrig-operator/);
  });

  it("a file the person added to a dropped skill keeps that skill whole, and is named", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    fs._store[`${TARGET}/skills/openrig-operator/my-notes.md`] = "mine";
    release(fs, bundled("0.2.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBe("# operator");
    expect(fs._store[`${TARGET}/skills/openrig-operator/my-notes.md`]).toBe("mine");
    expect(said(logger)).toMatch(/no longer ships skill openrig-operator, but it holds a change of the person's \(skills\/openrig-operator\/my-notes\.md added\)/);
  });

  it("the person's own skill and files elsewhere in the copy are never touched or named", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    fs._store[`${TARGET}/skills/mine/SKILL.md`] = "# my own skill";
    fs._store[`${TARGET}/notes.txt`] = "my note";
    release(fs, bundled("0.2.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/mine/SKILL.md`]).toBe("# my own skill");
    expect(fs._store[`${TARGET}/notes.txt`]).toBe("my note");
    expect(backedUp(fs).filter((k) => k.includes("/mine/") || k.endsWith("notes.txt"))).toEqual([]);
    expect(said(logger)).not.toMatch(/mine|notes\.txt/);
  });

  it("a copy from before the record: past releases' bytes are recognised; bytes no release shipped stay, named as unrecognised", async () => {
    const fs = moveFs({
      ...bundled("0.2.0"),
      "/plugin-history/openrig-core.shipped.json": JSON.stringify({
        "skills/openrig-architect/SKILL.md": [hashOf("# architect old"), hashOf("# architect")],
        "skills/permission-posture/SKILL.md": [hashOf("# posture")],
      }),
      [`${TARGET}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.0"}',
      [`${TARGET}/.codex-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.0"}',
      [`${TARGET}/skills/openrig-architect/SKILL.md`]: "# architect",
      [`${TARGET}/skills/permission-posture/SKILL.md`]: "# posture, edited",
    });
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-architect/SKILL.md`]).toBeUndefined();
    expect(fs._store[`${TARGET}/skills/permission-posture/SKILL.md`]).toBe("# posture, edited");
    expect(said(logger)).toMatch(/no longer ships skill permission-posture, but it holds a change of the person's \(skills\/permission-posture\/SKILL\.md changed\)/);
  });

  it("a copy from before the record, with no shipped history: nothing is removed", async () => {
    const fs = moveFs({ ...bundled("0.2.0"), [`${TARGET}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.1.0"}', [`${TARGET}/skills/openrig-architect/SKILL.md`]: "# architect" });
    await svc(fs).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-architect/SKILL.md`]).toBe("# architect");
  });

  it("an older bundled version changes nothing; a left-out skill is left to leaveOut", async () => {
    const older = moveFs({ ...bundled("0.1.0"), [`${TARGET}/.claude-plugin/plugin.json`]: '{"name":"openrig-core","version":"0.3.0"}', [`${TARGET}/skills/new-skill/SKILL.md`]: "# from 0.3.0",
      "/plugin-history/openrig-core.shipped.json": JSON.stringify({ "skills/new-skill/SKILL.md": [hashOf("# from 0.3.0")] }) });
    await svc(older).ensureVendored("openrig-core");
    expect(older._store[`${TARGET}/skills/new-skill/SKILL.md`]).toBe("# from 0.3.0");
    expect(older._store[RECORD]).toBeUndefined();
    const fs = moveFs(bundled("0.1.0", { "skills/digests/SKILL.md": "# digests" }));
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0", { "skills/digests/SKILL.md": "# digests 2" }));
    await svc(fs).ensureVendored("openrig-core", ["digests"]);
    expect(fs._store[`${TARGET}/skills/digests/SKILL.md`]).toBeUndefined();
    expect(backedUp(fs).filter((k) => k.endsWith("/skills/digests/SKILL.md"))).toHaveLength(1);
  });

  it("on disk: the dropped skill's folder leaves the copy, its bytes read back from backups, and the copy hashes as the shipped plugin for Codex", async () => {
    const realFs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
    const { nodePluginVendorFs } = await import("../src/domain/plugin-vendor-service.js");
    const { codexPluginContentHash, shippedCodexPluginContentHash } = await import("../src/domain/codex-owned-plugin-trust.js");
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), "c1-prune-"));
    try {
      const assets = path.join(root, "assets"), home = path.join(root, "home"), copy = path.join(home, "plugins", "openrig-core");
      const put = (file: string, text: string) => { realFs.mkdirSync(path.dirname(file), { recursive: true }); realFs.writeFileSync(file, text); };
      const ship = (version: string, skills: Record<string, string>) => {
        realFs.rmSync(assets, { recursive: true, force: true });
        put(path.join(assets, "openrig-core/.claude-plugin/plugin.json"), `{"name":"openrig-core","version":"${version}"}`);
        put(path.join(assets, "openrig-core/.codex-plugin/plugin.json"), `{"name":"openrig-core","version":"${version}"}`);
        for (const [rel, text] of Object.entries(skills)) put(path.join(assets, "openrig-core/skills", rel), text);
      };
      const vendor = () => new PluginVendorService({ vendoredAssetsDir: assets, userPluginsDir: path.join(home, "plugins"), fs: nodePluginVendorFs() }).ensureVendored("openrig-core");
      ship("0.1.0", { "openrig-user/SKILL.md": "# user", "openrig-operator/SKILL.md": "# operator", "openrig-operator/scripts/run.mjs": "run" });
      await vendor();
      ship("0.2.0", { "openrig-user/SKILL.md": "# user 2" });
      await vendor();
      expect(realFs.readdirSync(path.join(copy, "skills")).sort()).toEqual(["openrig-user"]);
      const backups = path.join(home, "backups", "managed-refresh");
      const moved = realFs.readdirSync(backups).map((id) => path.join(backups, id, "skills", "openrig-operator")).filter((dir) => realFs.existsSync(dir));
      expect(moved).toHaveLength(1);
      expect(realFs.readFileSync(path.join(moved[0]!, "SKILL.md"), "utf8")).toBe("# operator");
      expect(realFs.readFileSync(path.join(moved[0]!, "scripts/run.mjs"), "utf8")).toBe("run");
      expect(codexPluginContentHash(copy, true)).toBe(shippedCodexPluginContentHash(path.join(assets, "openrig-core"), true));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("a record a different build of the same version wrote isn't evidence: a skill only that build ships stays", async () => {
    // A packaged build added a skill (building-studio-apps, copied in at packaging) and recorded it; a build from a source checkout at the
    // same plugin version doesn't ship it. The equal version leaves the copy's bytes, so nothing would put it back.
    const ours = bundled("0.1.67");
    const fs = moveFs({
      ...ours,
      ...Object.fromEntries(Object.entries(ours).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])),
      [`${TARGET}/skills/building-studio-apps/SKILL.md`]: "# apps",
      [RECORD]: JSON.stringify({ version: "0.1.67", files: { "skills/building-studio-apps/SKILL.md": hashOf("# apps") } }),
    });
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/building-studio-apps/SKILL.md`]).toBe("# apps");
    expect(backedUp(fs)).toEqual([]);
    // A record from an older version still counts at an equal version (a copy upgraded by hand, say).
    const older = moveFs({
      ...ours,
      ...Object.fromEntries(Object.entries(ours).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])),
      [`${TARGET}/skills/openrig-operator/SKILL.md`]: "# operator",
      [RECORD]: JSON.stringify({ version: "0.1.66", files: { "skills/openrig-operator/SKILL.md": hashOf("# operator") } }),
    });
    await svc(older).ensureVendored("openrig-core");
    expect(older._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBeUndefined();
  });

  it("a move that fails keeps what proves the file OpenRig's, so a later start moves it, and the start after changes nothing", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));   // no shipped history: the record alone
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0"));
    const move = fs.rename;
    let failures = 1;
    fs.rename = (from: string, to: string) => { if (failures-- > 0) throw new Error("EBUSY"); move(from, to); };
    const first = vi.fn();
    await svc(fs, first).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBe("# operator");
    expect(said(first)).toMatch(/couldn't move .*openrig-operator\/SKILL\.md \(EBUSY\); it stays/);
    await svc(fs).ensureVendored("openrig-core");   // same version, the move works now
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBeUndefined();
    expect(backedUp(fs).filter((k) => k.includes("/openrig-operator/"))).toEqual([`${HOME}/backups/managed-refresh/<id>/skills/openrig-operator/SKILL.md`]);
    const before = { ...fs._store }, writes: string[] = [];
    const write = fs.writeFile;
    fs.writeFile = (p: string, c: string) => { writes.push(p); write(p, c); };
    await svc(fs).ensureVendored("openrig-core");
    expect(writes).toEqual([]);
    expect(fs._store).toEqual(before);
  });

  it("a file that can't be read keeps the evidence too: the check stops, and the next start finishes it", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0"));
    const read = fs.readFile;
    let failures = 1;
    fs.readFile = (p: string) => { if (p.endsWith("openrig-operator/SKILL.md") && failures-- > 0) throw new Error("EIO"); return read(p); };
    const first = vi.fn();
    await svc(fs, first).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBe("# operator");
    expect(said(first)).toMatch(/couldn't check 'openrig-core' for files it no longer ships \(EIO\)/);
    await svc(fs).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBeUndefined();
  });

  it("on disk: a link the person put at a dropped file's path is never followed or moved; its skill stays whole, and is named", async () => {
    const realFs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
    const { nodePluginVendorFs } = await import("../src/domain/plugin-vendor-service.js");
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), "c1-link-"));
    try {
      const assets = path.join(root, "assets", "plugins"), history = path.join(root, "assets", "plugin-history"), copy = path.join(root, "home", "plugins", "openrig-core");
      const put = (file: string, text: string) => { realFs.mkdirSync(path.dirname(file), { recursive: true }); realFs.writeFileSync(file, text); };
      for (const dir of [path.join(assets, "openrig-core"), copy]) {
        put(path.join(dir, ".claude-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, ".codex-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, "skills/openrig-user/SKILL.md"), "# user");
      }
      put(path.join(history, "openrig-core.shipped.json"), JSON.stringify({ "skills/openrig-operator/SKILL.md": [hashOf("# operator")] }));
      // The person's own skill, and their link to it where an old release's file was, with the same text.
      put(path.join(copy, "skills/my-operator/SKILL.md"), "# operator");
      realFs.mkdirSync(path.join(copy, "skills/openrig-operator"));
      realFs.symlinkSync("../my-operator/SKILL.md", path.join(copy, "skills/openrig-operator/SKILL.md"));
      const logger = vi.fn();
      await new PluginVendorService({ vendoredAssetsDir: assets, userPluginsDir: path.join(root, "home", "plugins"), fs: nodePluginVendorFs(), logger }).ensureVendored("openrig-core");
      const link = path.join(copy, "skills/openrig-operator/SKILL.md");
      expect(realFs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realFs.readFileSync(link, "utf8")).toBe("# operator");
      expect(realFs.readFileSync(path.join(copy, "skills/my-operator/SKILL.md"), "utf8")).toBe("# operator");
      expect(realFs.existsSync(path.join(root, "home", "backups"))).toBe(false);
      expect(said(logger)).toMatch(/no longer ships skill openrig-operator, but it holds a change of the person's \(skills\/openrig-operator\/SKILL\.md not a plain file\)/);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Review round on #5719: reads only once a start acts on the copy; an unreadable record is kept; a linked copy isn't
  // touched; the history's own entries only; a failed folder removal is said; the record is replaced whole.
  it("a newer installed copy is left as it is without reading the bundled files", async () => {
    const fs = moveFs({ ...bundled("0.1.0", { "skills/broken/SKILL.md": "x" }),
      ...Object.fromEntries(Object.entries(bundled("0.2.0")).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])) });
    const readFile = fs.readFile;
    fs.readFile = (p: string) => { if (p.endsWith("/skills/broken/SKILL.md")) throw new Error("EIO"); return readFile(p); };
    const logger = vi.fn();
    await expect(svc(fs, logger).ensureVendored("openrig-core")).resolves.not.toThrow();
    expect(said(logger)).toMatch(/is not newer than installed 0\.2\.0/);
  });

  // At equal versions the retirement reads every bundled file. One it can't read (here a file the copy doesn't hold, so the
  // mode repair skips it) leaves the copy and its record as they are, and the start goes on: the skills left out are still moved.
  it("an unreadable bundled file at equal versions keeps the record and the copy, and the exclusions still run", async () => {
    const fs = moveFs({ ...bundled("0.1.0", { "skills/new/SKILL.md": "# new" }),
      ...Object.fromEntries(Object.entries(bundled("0.1.0")).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])),
      [`${TARGET}/skills/digests/SKILL.md`]: "# digests", [RECORD]: JSON.stringify({ version: "0.0.9", files: {} }) });
    const recordBefore = fs._store[RECORD];
    const readFile = fs.readFile;
    fs.readFile = (p: string) => { if (p === "/asset-root/openrig-core/skills/new/SKILL.md") throw new Error("EIO"); return readFile(p); };
    const logger = vi.fn();
    await expect(svc(fs, logger).ensureVendored("openrig-core", ["digests"])).resolves.toBeUndefined();
    expect(said(logger)).toMatch(/couldn't read the bundled 'openrig-core' files \(EIO\); nothing removed, the record kept, and a later start tries again/);
    expect(fs._store[RECORD]).toBe(recordBefore);
    expect(fs._store[`${TARGET}/skills/openrig-user/SKILL.md`]).toBe("# openrig-user 0.1.0");
    expect(under(fs, `${TARGET}/skills/digests`)).toEqual([]);
  });

  // A record holding valid JSON that isn't a record (null) is kept as it is, nothing is retired that start, and the start goes
  // on; a normal record is used.
  it.each([["null", false], ['{"version":"0.0.9","files":{}}', true]] as const)("a record of %s: used only when it's a record, and the exclusions still run", async (text, used) => {
    const fs = moveFs({ ...bundled("0.1.0"), ...Object.fromEntries(Object.entries(bundled("0.1.0")).map(([k, v]) => [k.replace("/asset-root/openrig-core", TARGET), v])),
      [`${TARGET}/skills/digests/SKILL.md`]: "# digests", [RECORD]: text });
    const logger = vi.fn();
    await expect(svc(fs, logger).ensureVendored("openrig-core", ["digests"])).resolves.toBeUndefined();
    expect(under(fs, `${TARGET}/skills/digests`)).toEqual([]);
    if (used) expect(JSON.parse(fs._store[RECORD]!).version).toBe("0.1.0");
    else {
      expect(fs._store[RECORD]).toBe(text);
      expect(said(logger)).toMatch(/couldn't read .*openrig-core.* \(not a record\); kept as it is, nothing removed, and a later start tries again/);
    }
  });

  it("on disk: an empty folder where a dropped skill's file was keeps the whole skill, SKILL.md included, and is named", async () => {
    const realFs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
    const { nodePluginVendorFs } = await import("../src/domain/plugin-vendor-service.js");
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), "c1-emptydir-"));
    try {
      const assets = path.join(root, "assets", "plugins"), history = path.join(root, "assets", "plugin-history"), copy = path.join(root, "home", "plugins", "openrig-core");
      const put = (file: string, text: string) => { realFs.mkdirSync(path.dirname(file), { recursive: true }); realFs.writeFileSync(file, text); };
      for (const dir of [path.join(assets, "openrig-core"), copy]) {
        put(path.join(dir, ".claude-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, ".codex-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, "skills/openrig-user/SKILL.md"), "# user");
      }
      put(path.join(history, "openrig-core.shipped.json"), JSON.stringify({
        "skills/openrig-operator/SKILL.md": [hashOf("# operator")], "skills/openrig-operator/ref/a.md": [hashOf("a")] }));
      // The dropped skill as OpenRig shipped it, except that the person replaced one of its files with an empty folder.
      put(path.join(copy, "skills/openrig-operator/SKILL.md"), "# operator");
      realFs.mkdirSync(path.join(copy, "skills/openrig-operator/ref/a.md"), { recursive: true });
      const logger = vi.fn();
      await new PluginVendorService({ vendoredAssetsDir: assets, userPluginsDir: path.join(root, "home", "plugins"), fs: nodePluginVendorFs(), logger }).ensureVendored("openrig-core");
      expect(realFs.readFileSync(path.join(copy, "skills/openrig-operator/SKILL.md"), "utf8")).toBe("# operator");
      expect(realFs.lstatSync(path.join(copy, "skills/openrig-operator/ref/a.md")).isDirectory()).toBe(true);
      expect(realFs.existsSync(path.join(root, "home", "backups"))).toBe(false);
      expect(said(logger)).toMatch(/no longer ships skill openrig-operator, but it holds a change of the person's \(skills\/openrig-operator\/ref\/a\.md not a plain file\)/);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A scan of the copy that fails (an unreadable folder) proves nothing about what's there, so the evidence for OpenRig's files that
  // weren't moved is kept, even where a check then says the file is absent: once the copy can be read again, an unchanged dropped file goes.
  it("a failed scan keeps the record's evidence, and the next readable start removes the unchanged dropped file", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0"));
    const listFiles = fs.listFiles, exists = fs.exists, gone = `${TARGET}/skills/openrig-operator/SKILL.md`;
    fs.listFiles = (dir: string) => { if (dir === TARGET) throw new Error("EACCES"); return listFiles(dir); };
    fs.exists = (p: string) => (p === gone ? false : exists(p));
    const first = vi.fn();
    await svc(fs, first).ensureVendored("openrig-core");
    expect(said(first)).toMatch(/couldn't check 'openrig-core' for files it no longer ships \(EACCES\)/);
    expect(JSON.parse(fs._store[RECORD]!).unresolved?.["skills/openrig-operator/SKILL.md"]).toMatchObject({ version: "0.1.0" });
    fs.listFiles = listFiles; fs.exists = exists;
    await svc(fs).ensureVendored("openrig-core");
    expect(fs._store[gone]).toBeUndefined();
    expect(backedUp(fs).some((k) => k.endsWith("/skills/openrig-operator/SKILL.md"))).toBe(true);
  });

  it("a record that can't be read is kept, nothing is removed that start, and the next start finishes", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    const recordBefore = fs._store[RECORD];
    release(fs, bundled("0.2.0"));
    const readFile = fs.readFile;
    fs.readFile = (p: string) => { if (p === RECORD) throw new Error("EIO"); return readFile(p); };
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(fs._store[`${TARGET}/skills/openrig-operator/SKILL.md`]).toBe("# operator");
    expect(fs._store[RECORD]).toBe(recordBefore);
    expect(said(logger)).toMatch(/couldn't read .*openrig-core\.files\.json \(EIO\); kept as it is, nothing removed/);
    fs.readFile = readFile;
    await svc(fs).ensureVendored("openrig-core");
    expect(under(fs, `${TARGET}/skills/openrig-operator`)).toEqual([]);
  });

  it("a shipped-history lookup takes only the history's own entries: a file named constructor doesn't stop the cleanup", async () => {
    const fs = moveFs({ ...bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }), "/plugin-history/openrig-core.shipped.json": "{}" });
    await svc(fs).ensureVendored("openrig-core");
    fs._store[`${TARGET}/constructor`] = "mine";
    fs._store[`${TARGET}/__proto__`] = "mine too";
    release(fs, bundled("0.2.0"));
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(under(fs, `${TARGET}/skills/openrig-operator`)).toEqual([]);
    expect(fs._store[`${TARGET}/constructor`]).toBe("mine");
    expect(said(logger)).not.toMatch(/couldn't check/);
  });

  it("an emptied folder that can't be removed is named in the log", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    release(fs, bundled("0.2.0"));
    fs.rmdir.mockImplementation(() => { throw new Error("EBUSY"); });
    const logger = vi.fn();
    await svc(fs, logger).ensureVendored("openrig-core");
    expect(said(logger)).toMatch(/couldn't remove the emptied folder .*skills\/openrig-operator \(EBUSY\); it stays, empty/);
  });

  it("the record is replaced whole: a write that fails leaves the previous record readable", async () => {
    const fs = moveFs(bundled("0.1.0", { "skills/openrig-operator/SKILL.md": "# operator" }));
    await svc(fs).ensureVendored("openrig-core");
    const recordBefore = fs._store[RECORD]!;
    release(fs, bundled("0.2.0", { "skills/openrig-new/SKILL.md": "# new" }));
    const writeFile = fs.writeFile;
    fs.writeFile = (p: string, c: string) => { if (p.startsWith(`${RECORD}.`)) { fs._store[p] = c.slice(0, 5); throw new Error("ENOSPC"); } writeFile(p, c); };
    await svc(fs).ensureVendored("openrig-core");
    expect(fs._store[RECORD]).toBe(recordBefore);
    expect(() => JSON.parse(fs._store[RECORD]!)).not.toThrow();
  });

  it("on disk: a copy whose own folder is a link isn't cleaned: the tree it points to keeps every file", async () => {
    const realFs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
    const { nodePluginVendorFs } = await import("../src/domain/plugin-vendor-service.js");
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), "c1-linkroot-"));
    try {
      const assets = path.join(root, "assets", "plugins"), history = path.join(root, "assets", "plugin-history");
      const external = path.join(root, "elsewhere", "openrig-core"), plugins = path.join(root, "home", "plugins");
      const put = (file: string, text: string) => { realFs.mkdirSync(path.dirname(file), { recursive: true }); realFs.writeFileSync(file, text); };
      for (const dir of [path.join(assets, "openrig-core"), external]) {
        put(path.join(dir, ".claude-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, ".codex-plugin/plugin.json"), '{"name":"openrig-core","version":"0.1.67"}');
        put(path.join(dir, "skills/openrig-user/SKILL.md"), "# user");
      }
      put(path.join(history, "openrig-core.shipped.json"), JSON.stringify({ "skills/openrig-operator/SKILL.md": [hashOf("# operator")] }));
      put(path.join(external, "skills/openrig-operator/SKILL.md"), "# operator");
      realFs.mkdirSync(plugins, { recursive: true });
      realFs.symlinkSync(external, path.join(plugins, "openrig-core"));
      const logger = vi.fn();
      await new PluginVendorService({ vendoredAssetsDir: assets, userPluginsDir: plugins, fs: nodePluginVendorFs(), logger }).ensureVendored("openrig-core");
      expect(realFs.readFileSync(path.join(external, "skills/openrig-operator/SKILL.md"), "utf8")).toBe("# operator");
      expect(realFs.existsSync(path.join(root, "home", "backups"))).toBe(false);
      expect(said(logger)).toMatch(/is a link, so files it no longer ships aren't removed there/);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("openrig-core's shipped history", () => {
  it("recognises the skills 0.4 retired, as releases shipped them, and only paths outside today's plugin are retired", () => {
    const history = JSON.parse(readFileSync(new URL("../assets/plugin-history/openrig-core.shipped.json", import.meta.url), "utf8")) as Record<string, string[]>;
    for (const skill of ["openrig-architect", "openrig-operator", "agent-startup-and-context-ingestion"]) {
      expect(history[`skills/${skill}/SKILL.md`]?.length ?? 0, skill).toBeGreaterThan(0);
    }
    for (const hashes of Object.values(history)) for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
