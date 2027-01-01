// After building daemon, CLI and TUI: exercise the packed public entry without workspace aliases or a live daemon.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rewriteDaemonImports, rewriteWorkRulesImports } from "./rewrite-daemon-imports.mjs";
import { packEntry } from "./npm-pack-json.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "packages/cli");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-mcp-package-"));
const stage = path.join(temp, "stage");
const consumer = path.join(temp, "consumer");
const home = path.join(temp, "home");
const env = { PATH: process.env.PATH, HOME: home, OPENRIG_HOME: path.join(home, ".openrig"),
  ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
const run = (cmd, args, cwd = consumer, childEnv = env) => execFileSync(cmd, args, { cwd, env: childEnv, encoding: "utf8", timeout: 60_000 });

try {
  fs.mkdirSync(stage);
  fs.copyFileSync(path.join(cli, "package.json"), path.join(stage, "package.json"));
  for (const name of ["mcp.js", "mcp.d.ts"]) fs.copyFileSync(path.join(cli, name), path.join(stage, name));
  fs.cpSync(path.join(cli, "dist"), path.join(stage, "dist"), { recursive: true });
  fs.mkdirSync(path.join(stage, "daemon"));
  fs.cpSync(path.join(root, "packages/daemon/dist"), path.join(stage, "daemon/dist"), { recursive: true });
  // The release ships daemon/assets beside daemon/dist (build-package.sh), and compiled daemon modules import its
  // top-level runtime modules (for example ../assets/claude-hook-bridge.cjs). Stage those, and the Windows runtime that
  // compiled daemon modules import from its plugin folder (platform-env.ts, windows-command.ts) on every platform.
  fs.mkdirSync(path.join(stage, "daemon/assets"));
  const daemonAssets = path.join(root, "packages/daemon/assets");
  for (const name of fs.readdirSync(daemonAssets)) {
    if (/\.(cjs|d\.cts)$/.test(name)) fs.copyFileSync(path.join(daemonAssets, name), path.join(stage, "daemon/assets", name));
  }
  // Plugin scripts that compiled daemon modules import: the Windows runtime, and the shared home rule (openrig-compat.ts,
  // openrig-home-surface.ts). The release ships all of daemon/assets; this stage carries only what an import needs.
  for (const imported of ["plugins/openrig/hooks/scripts/windows-runtime.cjs", "plugins/openrig-core/hooks/scripts/openrig-home.cjs"]) {
    fs.mkdirSync(path.join(stage, "daemon/assets", path.dirname(imported)), { recursive: true });
    fs.copyFileSync(path.join(daemonAssets, imported), path.join(stage, "daemon/assets", imported));
  }
  fs.mkdirSync(path.join(stage, "tui"));
  fs.cpSync(path.join(root, "packages/tui/dist"), path.join(stage, "tui/dist"), { recursive: true });
  // The release ships the work rules beside the daemon (build-package.sh), and the daemon imports them.
  fs.mkdirSync(path.join(stage, "work-rules"));
  fs.cpSync(path.join(root, "packages/work-rules/dist"), path.join(stage, "work-rules/dist"), { recursive: true });
  // Use the actual release import rewrites, including declaration imports, on the staged compiled bytes.
  rewriteDaemonImports({ cliDir: stage, daemonPackageJsonPath: path.join(root, "packages/daemon/package.json") });
  rewriteWorkRulesImports({ cliDir: stage, workRulesPackageJsonPath: path.join(root, "packages/work-rules/package.json") });
  const packed = packEntry(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", temp], stage,
    { ...env, HOME: path.join(temp, "pack-home"), npm_config_cache: path.join(temp, "npm-cache") }));
  const modules = path.join(consumer, "node_modules");
  fs.mkdirSync(path.join(modules, "@openrig"), { recursive: true });
  fs.mkdirSync(home);
  run("tar", ["-xzf", path.join(temp, packed.filename), "-C", temp], temp);
  fs.renameSync(path.join(temp, "package"), path.join(modules, "@openrig/cli"));
  // Reuse installed third-party dependencies only. In particular no @openrig/daemon workspace link is visible here.
  for (const name of fs.readdirSync(path.join(root, "node_modules"))) {
    if (name.startsWith(".") || name === "@openrig") continue;
    fs.symlinkSync(path.join(root, "node_modules", name), path.join(modules, name), "dir");
  }
  fs.writeFileSync(path.join(consumer, "package.json"), '{"type":"module"}\n');
  fs.writeFileSync(path.join(consumer, "import.mjs"), `
    import assert from "node:assert/strict";
    import { fileURLToPath } from "node:url";
    import fs from "node:fs";
    import http from "node:http";
    import childProcess from "node:child_process";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const unexpected = () => { throw new Error("import attempted to start a server, process or request"); };
    http.createServer = unexpected;
    http.request = unexpected;
    childProcess.spawn = unexpected;
    childProcess.execFile = unexpected;
    globalThis.fetch = unexpected;
    syncBuiltinESMExports();
    const entry = await import("@openrig/cli/mcp.js");
    const deep = await import("@openrig/cli/dist/mcp-http.js");
    assert.equal(typeof entry.startMcpHttpServer, "function");
    assert.equal(entry.startMcpHttpServer, deep.startMcpHttpServer);
    assert.equal(entry.McpHttpConfigError, deep.McpHttpConfigError);
    // CLI context trace must retain its shared resolver after the release daemon-import rewrite.
    const trace = await import("@openrig/cli/dist/lib/topology-trace.js");
    const traced = trace.traceTopologyChain({ topologyRoot: "/unused-topology", legacyRigsRoot: "/unused-legacy", rig: "team", seat: "worker", name: "LEARNED.md",
      fs: { exists: () => false, read: () => { throw new Error("unexpected file read"); } } });
    assert.deepEqual(traced.levels.map((level) => [level.altitude, level.source]), [["instance", "absent"], ["rig", "absent"], ["seat", "absent"]]);
    const require = createRequire(import.meta.url);
    assert.equal(require.resolve("@openrig/cli/dist/client"), fileURLToPath(import.meta.resolve("@openrig/cli/dist/client.js")));
    assert.equal(fileURLToPath(import.meta.resolve("@openrig/cli/mcp.js")), ${JSON.stringify(path.join(modules, "@openrig/cli/mcp.js"))});
    assert.equal(JSON.parse(fs.readFileSync(fileURLToPath(import.meta.resolve("@openrig/cli/package.json")), "utf8")).name, "@openrig/cli");
    assert.deepEqual(fs.readdirSync(process.env.HOME), []);
  `);
  run(process.execPath, [path.join(consumer, "import.mjs")]);
  fs.writeFileSync(path.join(consumer, "consumer.ts"), `
    import { startMcpHttpServer, McpHttpConfigError, type McpHttpOptions, type McpAccess, type CallerResolver, type CallerResolution, type McpInstructionExtension, type BindingLeaveRequest, type BindingLeaveResult } from "@openrig/cli/mcp.js";
    const options: McpHttpOptions = { daemonUrl: "http://127.0.0.1:1", host: "127.0.0.1", port: 0, tokenFile: "local.json" };
    // @ts-expect-error a typed endpoint port must not degrade to any through the package declarations
    const invalidPort: McpHttpOptions = { ...options, port: "not-a-port" };
    const scope: McpAccess = { principal: "local", owner: false, rigs: ["team"], roots: [], workspace: false };
    // @ts-expect-error typed access must not degrade to any either
    const invalidAccess: McpAccess = { ...scope, owner: "yes" };
    const resolver: CallerResolver = async ({ bearer, instance, methods, signal }) => {
      const metadata: readonly string[] = methods;
      const answer: CallerResolution = { ok: true, seat: "guest@team", principal: { source: "local-authority", id: "guest" }, access: scope };
      void bearer; void instance; void metadata; void signal;
      return answer;
    };
    // @ts-expect-error an incomplete resolved caller must not degrade to any
    const invalidResolver: CallerResolver = async () => ({ ok: true, seat: "guest@team" });
    const instructions: McpInstructionExtension = { introduction: "Read the team guide.", resources: [
      { uri: "team://reference/guide", name: "team-guide", mimeType: "text/plain", text: "Team guidance" },
    ] };
    // @ts-expect-error resource text must stay typed through the public package
    const invalidInstructions: McpInstructionExtension = { resources: [{ uri: "team://reference/guide", name: "guide", mimeType: "text/plain", text: 3 }] };
    const onBindingLeave = async (request: BindingLeaveRequest, signal: AbortSignal): Promise<BindingLeaveResult> => {
      void request.token; void signal;
      return { removalRevision: request.removalRevision, alreadyRemoved: true };
    };
    // @ts-expect-error the provider receipt must remain typed through packed declarations
    const invalidLeave: BindingLeaveResult = { removalRevision: "r1", removedAt: 3 };
    void invalidLeave;
    const endpoint: Promise<{ url: string; authenticated: boolean; close(): Promise<void> }> = startMcpHttpServer({ ...options, resolver, resolverTimeoutMs: 5000, instructions, onBindingLeave });
    void invalidInstructions;
    void invalidResolver;
    const error: Error = new McpHttpConfigError("configuration");
    void endpoint; void error; void invalidPort; void invalidAccess;
  `);
  run(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict",
    "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "consumer.ts"]);
  console.log("Packed MCP ESM import, legacy paths, side-effect checks and typed consumer passed (no live server).");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
