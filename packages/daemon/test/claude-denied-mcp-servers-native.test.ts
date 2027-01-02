import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { composeClaudeLaunchSettings, transportClaudeSettings } from "../src/adapters/claude-settings-transport.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";

// Opt-in: OPENRIG_REAL_CLAUDE_BIN=/path/to/claude. The hermetic setup puts a stub `claude` first on PATH, so the
// real binary is named explicitly. Only the init event is read. The fixture home has no login, so Claude then stops
// without a model call. Both servers run /bin/false: a server Claude tried to start is listed as failed.
const claude = process.env["OPENRIG_REAL_CLAUDE_BIN"];
const mcpConfig = JSON.stringify({ mcpServers: Object.fromEntries(["probe-a", "probe-b"].map(name => [name, { command: "/bin/false", args: [] }])) });

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** The MCP servers a real Claude lists at startup for a seat launch composed exactly as OpenRig composes it. */
function serversAtInit(claudeDeniedMcpServers?: string[], applied = claudeDeniedMcpServers !== undefined): string[] {
  const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, managedCompaction: true,
    claudePermissions: { allow: [], deny: ["Read(./private/**)"] }, ...(claudeDeniedMcpServers ? { claudeDeniedMcpServers } : {}) });
  const home = mkdtempSync(join(tmpdir(), "claude-denied-mcp-")); homes.push(home);
  // Composed and transported as a launch does it, so a large value goes to Claude as a file.
  const seat = { openrigHome: join(home, "openrig"), session: "native@test" }, warnings: string[] = [];
  const composed = composeClaudeLaunchSettings(args, seat, home, warnings, value => value, undefined, undefined,
    claudeDeniedMcpServers ? { saved: claudeDeniedMcpServers } : undefined);
  const sent = transportClaudeSettings(composed, seat, warnings);
  const settings = sent[sent.indexOf("--settings") + 1]!;
  const value = JSON.parse(settings.startsWith("{") ? settings : readFileSync(settings, "utf8")) as object;
  expect("deniedMcpServers" in value).toBe(applied);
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

  it("A16.8 applies a list of about 1.5 MiB, and starts without one of about 2.5 MiB", () => {
    const list = (bytes: number) => ["probe-a", "x".repeat(bytes)];
    const fits = serversAtInit(list(1_500_000));
    expect(fits).toContain("probe-b");
    expect(fits).not.toContain("probe-a");
    expect(serversAtInit(list(2_500_000), false)).toEqual(expect.arrayContaining(["probe-a", "probe-b"]));
  }, 150_000);
});
