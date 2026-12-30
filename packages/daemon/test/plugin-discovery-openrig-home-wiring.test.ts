// bug-fix slice plugin-discovery-respects-openrig-home — wiring test.
//
// Verifies the startup-time wiring of PluginDiscoveryService honors
// `OPENRIG_HOME` env override (HG-1, HG-3, HG-4 per IMPL-PRD §5). The
// service-level tests in plugin-discovery-service.test.ts cover the
// scan logic against injected paths; THIS test covers the call-site
// resolution in startup.ts that pre-fix hardcoded
// `~/.openrig/plugins`. Without this gate, the next regression at the
// call site would only surface via end-to-end VM dogfood exercise
// (which is exactly how velocity-qa caught the bug originally).
//
// HG-5 (audit-grep) is asserted as a static check in the second
// describe: no `homedir().*\.openrig.*plugins` literal remains in
// daemon src.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createDaemon } from "../src/startup.js";

let tmpHome: string;
let savedHome: string | undefined;
let savedNoKernel: string | undefined;
let savedClaudeConfigDir: string | undefined;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), "openrig-home-wiring-"));
  savedHome = process.env.OPENRIG_HOME;
  savedNoKernel = process.env.OPENRIG_NO_KERNEL;
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.OPENRIG_HOME = tmpHome;
  process.env.OPENRIG_NO_KERNEL = "1"; // belt-and-suspenders; vitest already auto-skips
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OPENRIG_HOME;
  else process.env.OPENRIG_HOME = savedHome;
  if (savedNoKernel === undefined) delete process.env.OPENRIG_NO_KERNEL;
  else process.env.OPENRIG_NO_KERNEL = savedNoKernel;
  if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
  rmSync(tmpHome, { recursive: true, force: true });
});

function writeClaudePluginManifest(pluginDir: string, manifest: Record<string, unknown>) {
  const pluginDotDir = join(pluginDir, ".claude-plugin");
  mkdirSync(pluginDotDir, { recursive: true });
  writeFileSync(join(pluginDotDir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function writeCodexPluginManifest(pluginDir: string, manifest: Record<string, unknown>) {
  const pluginDotDir = join(pluginDir, ".codex-plugin");
  mkdirSync(pluginDotDir, { recursive: true });
  writeFileSync(join(pluginDotDir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function writeHookRegistry(
  pluginDir: string,
  runtime: "claude" | "codex",
  events: string[],
  command: string,
) {
  const hooksDir = join(pluginDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, `${runtime}.json`), JSON.stringify({
    hooks: Object.fromEntries(events.map((event) => [
      event,
      [{ hooks: [{ type: "command", command, timeout: 5 }] }],
    ])),
  }, null, 2));
}

function refocusProviders(runtime: "claude" | "codex"): string[] {
  const pluginsDir = join(tmpHome, "plugins");
  return readdirSync(pluginsDir)
    .filter((plugin) => {
      try {
        return readFileSync(join(pluginsDir, plugin, "hooks", `${runtime}.json`), "utf8")
          .includes("/hooks/scripts/refocus.cjs");
      } catch {
        return false;
      }
    })
    .sort();
}

describe("plugin discovery honors OPENRIG_HOME (HG-1, HG-3, HG-4)", () => {
  it("scans <OPENRIG_HOME>/plugins and finds a plugin placed there", async () => {
    // Vendor a synthetic plugin at <OPENRIG_HOME>/plugins/example/
    const pluginDir = join(tmpHome, "plugins", "example");
    writeClaudePluginManifest(pluginDir, {
      name: "example",
      version: "0.1.0",
      description: "test plugin",
    });

    const { deps, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      const service = deps.pluginDiscoveryService;
      expect(service).toBeDefined();
      const plugins = await service!.listPlugins({});
      const ids = plugins.map((p) => p.id);
      expect(ids).toContain("example");
      expect(refocusProviders("claude")).toEqual(["openrig-core"]);
      expect(refocusProviders("codex")).toEqual(["openrig-core"]);
    } finally {
      db.close();
    }
  });

  it("starts with a historical openrig-lab refocus registration left by an upgrade", async () => {
    const lab = join(tmpHome, "plugins", "openrig-lab");
    writeClaudePluginManifest(lab, {
      name: "openrig-lab",
      version: "0.1.0",
      hooks: "./hooks/claude.json",
    });
    writeCodexPluginManifest(lab, {
      name: "openrig-lab",
      version: "0.1.0",
      hooks: "./hooks/codex.json",
    });
    writeHookRegistry(
      lab,
      "claude",
      ["SessionStart", "UserPromptSubmit", "Stop", "PostCompact"],
      'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"',
    );
    writeHookRegistry(
      lab,
      "codex",
      ["SessionStart", "UserPromptSubmit", "Stop"],
      'node "${PLUGIN_ROOT}/hooks/scripts/refocus.cjs"',
    );

    const { deps, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      expect(deps.pluginDiscoveryService!.listPlugins().map((plugin) => plugin.id)).toContain("openrig-lab");
      expect(JSON.parse(readFileSync(join(lab, ".claude-plugin", "plugin.json"), "utf8"))).not.toHaveProperty("hooks");
      expect(JSON.parse(readFileSync(join(lab, ".codex-plugin", "plugin.json"), "utf8"))).not.toHaveProperty("hooks");
      expect(JSON.parse(readFileSync(join(lab, "hooks", "claude.json"), "utf8"))).toEqual({ hooks: {} });
      expect(JSON.parse(readFileSync(join(lab, "hooks", "codex.json"), "utf8"))).toEqual({ hooks: {} });
      expect(refocusProviders("claude")).toEqual(["openrig-core"]);
      expect(refocusProviders("codex")).toEqual(["openrig-core"]);
    } finally {
      db.close();
    }
  });

  it("vendor + discovery resolve to the SAME OPENRIG_HOME-rooted path (path startsWith verification)", async () => {
    // Hardened symmetric-resolution check: assert the discovered
    // PluginEntry.path actually lives under <tmpHome>/plugins, not
    // just that an id with the same name appeared. A host with
    // ~/.openrig/plugins/openrig-core would otherwise let pre-fix
    // code satisfy the id-only assertion from the wrong root.
    //
    // Two layers of evidence:
    //   1. Synthetic plugin id (NOT 'openrig-core' — that name exists
    //      at the host default location on some operators' machines,
    //      so it wouldn't discriminate pre-fix vs post-fix code).
    //   2. PluginEntry.path startsWith <tmpHome>/plugins/<unique-id>.
    const uniqueId = `synthetic-cross-leak-${Date.now()}`;
    const pluginDir = join(tmpHome, "plugins", uniqueId);
    writeClaudePluginManifest(pluginDir, {
      name: uniqueId,
      version: "0.1.0",
      description: "cross-leak probe",
    });

    const { deps, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      const plugins = await deps.pluginDiscoveryService!.listPlugins({});
      const entry = plugins.find((p) => p.id === uniqueId);
      expect(entry, `discovery should surface synthetic plugin ${uniqueId}`).toBeDefined();
      expect(entry!.source).toBe("vendored");
      // Path-startsWith proof: discovery resolved against tmpHome,
      // not the host's default ~/.openrig.
      expect(entry!.path.startsWith(join(tmpHome, "plugins"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("wires CLAUDE_CONFIG_DIR into PluginDiscoveryService claudeCacheDir and multi-root AskService HistoryQuery", async () => {
    const unique = `${Date.now()}-${process.pid}`;
    const customClaudeDir = join(tmpHome, "custom-claude");
    const seatClaudeDir = join(tmpHome, "seat-claude");
    const customPluginId = `custom-claude-plugin-${unique}`;
    const decoyPluginId = `default-claude-plugin-${unique}`;
    const customCachePluginDir = join(customClaudeDir, "plugins", "cache", "test-mkt", customPluginId, "1.0.0");
    const decoyCachePluginDir = join(homedir(), ".claude", "plugins", "cache", "test-mkt", decoyPluginId, "1.0.0");

    const daemonToken = `daemon-tok-${unique}`;
    const daemonProjectDir = join(customClaudeDir, "projects", "-Users-me-proj");
    const daemonJsonlPath = join(daemonProjectDir, `${daemonToken}.jsonl`);

    const seatToken = `seat-tok-${unique}`;
    const seatProjectDir = join(seatClaudeDir, "projects", "-Users-me-seat");
    const seatJsonlPath = join(seatProjectDir, `${seatToken}.jsonl`);

    const defaultToken = `default-tok-${unique}`;
    const defaultProjectDir = join(homedir(), ".claude", "projects", `-openrig-wiring-${unique}`);
    const defaultJsonlPath = join(defaultProjectDir, `${defaultToken}.jsonl`);

    writeClaudePluginManifest(customCachePluginDir, {
      name: customPluginId,
      version: "1.0.0",
      description: "custom CLAUDE_CONFIG_DIR cache plugin",
    });
    writeClaudePluginManifest(decoyCachePluginDir, {
      name: decoyPluginId,
      version: "1.0.0",
      description: "default ~/.claude cache plugin",
    });
    mkdirSync(daemonProjectDir, { recursive: true });
    writeFileSync(
      daemonJsonlPath,
      JSON.stringify({ type: "assistant", text: "CUSTOM_CLAUDE_MARKER found here" }) + "\n",
      "utf-8",
    );
    mkdirSync(seatProjectDir, { recursive: true });
    writeFileSync(
      seatJsonlPath,
      JSON.stringify({ type: "assistant", text: "SEAT_CLAUDE_MARKER found here" }) + "\n",
      "utf-8",
    );
    mkdirSync(defaultProjectDir, { recursive: true });
    writeFileSync(
      defaultJsonlPath,
      JSON.stringify({ type: "assistant", text: "DEFAULT_CLAUDE_MARKER found here" }) + "\n",
      "utf-8",
    );

    process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
    const { deps, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      const plugins = deps.pluginDiscoveryService!.listPlugins({});
      const customEntry = plugins.find((p) => p.id === `claude-cache:test-mkt/${customPluginId}/1.0.0`);
      const decoyEntry = plugins.find((p) => p.id === `claude-cache:test-mkt/${decoyPluginId}/1.0.0`);
      expect(customEntry).toBeDefined();
      expect(customEntry!.source).toBe("claude-cache");
      expect(customEntry!.path.startsWith(join(customClaudeDir, "plugins", "cache"))).toBe(true);
      expect(decoyEntry).toBeUndefined();

      const rig = deps.rigRepo.createRig("claude-ask-rig");
      deps.rigRepo.addNode(rig.id, "dev.worker", {
        runtime: "claude-code",
        env: { CLAUDE_CONFIG_DIR: seatClaudeDir },
      });

      // 1. Daemon-level CLAUDE_CONFIG_DIR root
      const daemonAsk = await deps.askService!.ask("claude-ask-rig", "CUSTOM_CLAUDE_MARKER", { session: daemonToken });
      expect(daemonAsk.session?.found).toBe(true);
      expect(daemonAsk.session?.path).toBe(daemonJsonlPath);
      if (daemonAsk.evidence.backend !== "none") {
        expect(daemonAsk.session?.excerpts.some((e) => e.includes("CUSTOM_CLAUDE_MARKER"))).toBe(true);
      }

      // 2. Seat-declared CLAUDE_CONFIG_DIR root (resolved dynamically from DB after boot)
      const seatAsk = await deps.askService!.ask("claude-ask-rig", "SEAT_CLAUDE_MARKER", { session: seatToken });
      expect(seatAsk.session?.found).toBe(true);
      expect(seatAsk.session?.path).toBe(seatJsonlPath);
      if (seatAsk.evidence.backend !== "none") {
        expect(seatAsk.session?.excerpts.some((e) => e.includes("SEAT_CLAUDE_MARKER"))).toBe(true);
      }

      // 3. Default ~/.claude/projects fallback root
      const defaultAsk = await deps.askService!.ask("claude-ask-rig", "DEFAULT_CLAUDE_MARKER", { session: defaultToken });
      expect(defaultAsk.session?.found).toBe(true);
      expect(defaultAsk.session?.path).toBe(defaultJsonlPath);
      if (defaultAsk.evidence.backend !== "none") {
        expect(defaultAsk.session?.excerpts.some((e) => e.includes("DEFAULT_CLAUDE_MARKER"))).toBe(true);
      }
    } finally {
      db.close();
      rmSync(join(homedir(), ".claude", "plugins", "cache", "test-mkt", decoyPluginId), { recursive: true, force: true });
      rmSync(defaultProjectDir, { recursive: true, force: true });
    }
  });

  it("falls back to ~/.claude/plugins/cache when CLAUDE_CONFIG_DIR is empty", async () => {
    const fallbackPluginId = `empty-env-fallback-${Date.now()}`;
    const defaultCachePluginDir = join(homedir(), ".claude", "plugins", "cache", "test-mkt", fallbackPluginId, "1.0.0");
    writeClaudePluginManifest(defaultCachePluginDir, {
      name: fallbackPluginId,
      version: "1.0.0",
      description: "default fallback cache plugin",
    });

    process.env.CLAUDE_CONFIG_DIR = "";
    const { deps, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      const plugins = deps.pluginDiscoveryService!.listPlugins({});
      const entry = plugins.find((p) => p.id === `claude-cache:test-mkt/${fallbackPluginId}/1.0.0`);
      expect(entry).toBeDefined();
      expect(entry!.path.startsWith(join(homedir(), ".claude", "plugins", "cache"))).toBe(true);
    } finally {
      db.close();
      rmSync(join(homedir(), ".claude", "plugins", "cache", "test-mkt", fallbackPluginId), { recursive: true, force: true });
    }
  });
});

describe("plugin-discovery-respects-openrig-home audit (HG-2, HG-5)", () => {
  // T5: static-grep audit — no hardcoded `homedir() ... .openrig ...
  // plugins` literal should remain in daemon src. Comments OK; runtime
  // path construction NOT OK. This test will fail if a future change
  // reintroduces the hardcoded path that velocity-qa VM dogfood
  // exposed.
  it("no daemon src file constructs the plugins path via homedir() literal", () => {
    const daemonSrcDir = resolve(__dirname, "..", "src");
    const offenders: string[] = [];
    const NEEDLE = /homedir\(\)\s*,\s*["']\.openrig["']\s*,\s*["']plugins["']/;
    const NEEDLE_PATH_JOIN = /path\.join\([^)]*homedir\(\)[^)]*\.openrig[^)]*plugins/;

    function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
        const text = readFileSync(full, "utf-8");
        // Strip line comments + block comments to avoid false positives
        // on documentation that mentions the legacy path.
        const stripped = text
          .split("\n")
          .map((line) => {
            const idx = line.indexOf("//");
            return idx === -1 ? line : line.slice(0, idx);
          })
          .join("\n")
          .replace(/\/\*[\s\S]*?\*\//g, "");
        if (NEEDLE.test(stripped) || NEEDLE_PATH_JOIN.test(stripped)) {
          offenders.push(full.replace(daemonSrcDir + "/", ""));
        }
      }
    }
    walk(daemonSrcDir);
    if (offenders.length > 0) {
      throw new Error(
        `Daemon src files still construct plugins path via homedir() literal — must use getDefaultOpenRigPath('plugins') instead:\n  - ${offenders.join("\n  - ")}`,
      );
    }
    // Reference the unused import deliberately to silence lint
    void statSync;
    void dirname;
  });
});
