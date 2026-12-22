import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";

// Opt-in: OPENRIG_REAL_CLAUDE_BIN=/path/to/claude. The hermetic setup puts a stub `claude` first on PATH, so the
// real binary is named explicitly. Only the init event is read. The fixture home has no login, so Claude then stops
// without a model call. Both servers run /bin/false: a server Claude tried to start is listed as failed.
const claude = process.env["OPENRIG_REAL_CLAUDE_BIN"];
const mcpConfig = JSON.stringify({ mcpServers: Object.fromEntries(["probe-a", "probe-b"].map(name => [name, { command: "/bin/false", args: [] }])) });

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** The MCP servers a real Claude lists at startup for a seat launch composed exactly as OpenRig composes it. */
function serversAtInit(claudeDeniedMcpServers?: string[]): string[] {
  const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, managedCompaction: true,
    claudePermissions: { allow: [], deny: ["Read(./private/**)"] }, ...(claudeDeniedMcpServers ? { claudeDeniedMcpServers } : {}) });
  const settings = args[args.indexOf("--settings") + 1]!;
  expect(Object.keys(JSON.parse(settings)).includes("deniedMcpServers")).toBe(claudeDeniedMcpServers !== undefined);
  const home = mkdtempSync(join(tmpdir(), "claude-denied-mcp-")); homes.push(home);
  const configDir = join(home, ".claude"); mkdirSync(configDir);
  // No inherited credentials: the fixture home must stay logged out.
  const result = spawnSync(claude!, ["-p", "probe", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", mcpConfig, "--settings", settings],
    { cwd: home, env: { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: configDir }, input: "", encoding: "utf8", timeout: 60_000 });
  const events = result.stdout.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as { type: string; subtype?: string; mcp_servers?: { name: string }[] });
  const init = events.find(event => event.type === "system" && event.subtype === "init");
  expect(init, result.stderr).toBeDefined();
  return init!.mcp_servers!.map(server => server.name);
}

describe.skipIf(!claude)("a seat's denied MCP servers reach real Claude", () => {
  it("T12 starts every configured server but the denied one", () => {
    expect(serversAtInit()).toEqual(expect.arrayContaining(["probe-a", "probe-b"]));
    const servers = serversAtInit(["probe-a"]);
    expect(servers).toContain("probe-b");
    expect(servers).not.toContain("probe-a");
  }, 150_000);
});
