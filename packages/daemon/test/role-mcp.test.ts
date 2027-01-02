import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { claudeRoleMcpLaunchError, compileRoleMcp, legacyClaudeMcpOptOutWarning, roleMcpReader } from "../src/domain/role-mcp.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });
const document = JSON.stringify({ mcpServers: {
  docs: { type: "stdio", command: "fixture-docs", args: ["--workspace", "a b"], env_vars: ["DOCS_TOKEN"] },
  logs: { type: "http", url: "https://example.invalid/mcp", bearer_token_env_var: "LOGS_TOKEN", headers_env: { "X-Tenant": "TENANT" } },
} });

describe("role MCP native configuration", () => {
  it("warns only about an unmarked, no-longer-selected strict empty map in actual MCP options", () => {
    const args = ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
    expect(legacyClaudeMcpOptOutWarning(args)).toContain("older OpenRig opt-out");
    expect(legacyClaudeMcpOptOutWarning(["--strict-mcp-config=true", '--mcp-config={"mcpServers": { }}'])).toBeDefined();
    expect(legacyClaudeMcpOptOutWarning(args, "none")).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(args, undefined, true)).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(args.slice(1))).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(["--strict-mcp-config=false", ...args.slice(1)])).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(["--", ...args])).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(["--system-prompt", ...args])).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(["--strict-mcp-config", "--mcp-config", "native.json"])).toBeUndefined();
    expect(legacyClaudeMcpOptOutWarning(["--strict-mcp-config", "--mcp-config", document])).toBeUndefined();
  });

  it("reserves a smaller launch budget on Windows", () => {
    const role = compileRoleMcp({ text: JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "x".repeat(9000) } } }),
      resourceId: "role", runtime: "claude-code" });
    expect(claudeRoleMcpLaunchError(role.args, "linux")).toBeUndefined();
    expect(claudeRoleMcpLaunchError(role.args, "win32")).toContain("8192-byte launch budget");
  });

  it("round-trips TOML control characters in argument values and header keys", () => {
    const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("") + "\u007f";
    const header = "X-Fixture\u007f";
    const result = compileRoleMcp({ text: JSON.stringify({ mcpServers: {
      docs: { type: "stdio", command: "fixture", args: [controls, 'quotes " and backslash \\'] },
      logs: { type: "http", url: "https://example.invalid", headers_env: { [header]: "TOKEN" } },
    } }), resourceId: "role", runtime: "codex" });
    const servers = result.args.filter((_, index) => index % 2).flatMap(text => Object.values(parse(text).mcp_servers ?? {}));
    expect(servers).toEqual([
      { command: "fixture", args: [controls, 'quotes " and backslash \\'], enabled: true },
      { url: "https://example.invalid", env_http_headers: { [header]: "TOKEN" }, enabled: true },
    ]);
  });

  it("one declaration reaches both native formats without resolving a credential", () => {
    const claude = compileRoleMcp({ text: document, resourceId: "roles:lead", runtime: "claude-code" });
    expect(claude.args[0]).toBe("--mcp-config");
    const map = JSON.parse(claude.args[1] ?? "").mcpServers;
    expect(Object.values(map)).toEqual([
      { type: "stdio", command: "fixture-docs", args: ["--workspace", "a b"], env: { DOCS_TOKEN: "${DOCS_TOKEN}" } },
      { type: "http", url: "https://example.invalid/mcp", headers: { "X-Tenant": "${TENANT}", Authorization: "Bearer ${LOGS_TOKEN}" } },
    ]);
    const codex = compileRoleMcp({ text: document, resourceId: "roles:lead", runtime: "codex" });
    const tables = codex.args.filter((_, index) => index % 2).map(text => parse(text));
    expect(JSON.stringify(tables)).toContain('"env_vars":["DOCS_TOKEN"]');
    expect(JSON.stringify(tables)).toContain('"bearer_token_env_var":"LOGS_TOKEN"');
    expect(JSON.stringify(tables)).toContain('"env_http_headers":{"X-Tenant":"TENANT"}');
    expect(Object.keys(map)).toEqual(tables.flatMap(table => Object.keys(table.mcp_servers ?? {})));
    expect(claude.warnings.join(" ")).toContain("not verified");
  });

  it.each(["claude-code", "codex"] as const)("keeps non-loopback HTTP credential references visible with a warning for %s", runtime => {
    const result = compileRoleMcp({ text: JSON.stringify({ mcpServers: {
      bearer: { type: "http", url: "http://service.invalid/mcp", bearer_token_env_var: "TOKEN" },
      header: { type: "http", url: "http://100.64.0.1/mcp", headers_env: { "X-Key": "KEY" } },
      https: { type: "http", url: "https://service.invalid/mcp", bearer_token_env_var: "TOKEN" },
      localhost: { type: "http", url: "http://localhost/mcp", bearer_token_env_var: "TOKEN" },
      ipv4: { type: "http", url: "http://127.0.0.1/mcp", headers_env: { "X-Key": "KEY" } },
      ipv6: { type: "http", url: "http://[::1]/mcp", bearer_token_env_var: "TOKEN" },
      anonymous: { type: "http", url: "http://service.invalid/mcp", headers_env: {} },
    } }), resourceId: "role", runtime });
    const servers = runtime === "claude-code" ? Object.values(JSON.parse(result.args[1]!).mcpServers)
      : result.args.filter((_, index) => index % 2).flatMap(text => Object.values(parse(text).mcp_servers ?? {}));
    expect(servers).toHaveLength(7);
    const warnings = result.warnings.filter(warning => warning.includes("unencrypted"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("role/bearer:");
    expect(warnings[1]).toContain("role/header:");
    for (const warning of warnings) {
      expect(warning).toContain("tailnet");
      expect(warning).toContain("https://");
      expect(warning).not.toContain("TOKEN");
      expect(warning).not.toContain("KEY");
    }
  });

  it.each(["claude-code", "codex"] as const)("the %s reader uses only the seat's saved selection and leaves synthetic account bytes alone", runtime => {
    const root = mkdtempSync(path.join(tmpdir(), "role-mcp-")); roots.push(root);
    const config = path.join(root, "account-config"), source = path.join(root, "lead.json");
    writeFileSync(config, 'native settings and synthetic auth sentinel\n');
    writeFileSync(source, document);
    const before = readFileSync(config);
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE node_startup_context(node_id TEXT, projection_entries_json TEXT)");
      db.prepare("INSERT INTO node_startup_context VALUES (?, ?)").run("lead", JSON.stringify([
        { category: "runtime_resource", resourceType: "mcp_servers", effectiveId: "roles:lead", absolutePath: source },
      ]));
      db.prepare("INSERT INTO node_startup_context VALUES (?, ?)").run("builder", "[]");
      const read = roleMcpReader(db);
      expect(read("lead", runtime).args.join(" ")).toContain("fixture-docs");
      expect(read("builder", runtime)).toEqual({ args: [], warnings: [] });
      expect(readFileSync(config)).toEqual(before);
      expect(read("lead", runtime).args.join(" ")).not.toContain("synthetic auth sentinel");
    } finally { db.close(); }
  });

  it.each(["claude-code", "codex"] as const)("unsupported settings are visible in %s and cannot silently weaken a server", runtime => {
    const text = JSON.stringify({ mcpServers: {
      unsafe: { type: "stdio", command: "fixture", allowedTools: ["one"] },
      helper: { type: "http", url: "https://example.invalid", headersHelper: "do-not-run" },
      good: { type: "stdio", command: "safe-fixture" },
    } });
    const result = compileRoleMcp({ text, resourceId: "role", runtime });
    expect(result.args.join(" ")).toContain("safe-fixture");
    expect(result.args.join(" ")).not.toContain("do-not-run");
    expect(result.args.join(" ")).not.toContain('"fixture"');
    expect(result.warnings.join(" ")).toContain("role/unsafe: unsupported");
    expect(result.warnings.join(" ")).toContain("role/helper: unsupported");
    expect(result.warnings.join(" ")).toContain("allowedTools");
    expect(result.warnings.join(" ")).toContain("headersHelper");
  });

  it("different roles do not collide with each other's native server names", () => {
    const lead = compileRoleMcp({ text: document, resourceId: "lead:servers", runtime: "codex" });
    const builder = compileRoleMcp({ text: document, resourceId: "builder:servers", runtime: "codex" });
    expect(lead.args[1]?.split("=")[0]).not.toBe(builder.args[1]?.split("=")[0]);
  });

  it("malformed configuration does not expose its content as an error", () => {
    expect(compileRoleMcp({ text: "sensitive-invalid-value", resourceId: "role", runtime: "codex" }))
      .toEqual({ args: [], warnings: ["role: role MCP declaration is not valid JSON; no servers configured."] });
  });

  it("names an unreadable selected declaration while retaining other valid servers", () => {
    const root = mkdtempSync(path.join(tmpdir(), "role-mcp-unreadable-")); roots.push(root);
    const source = path.join(root, "valid.json"); writeFileSync(source, document);
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE node_startup_context(node_id TEXT, projection_entries_json TEXT)");
      db.prepare("INSERT INTO node_startup_context VALUES (?, ?)").run("lead", JSON.stringify([
        { category: "runtime_resource", resourceType: "mcp_servers", effectiveId: "broken", absolutePath: path.join(root, "absent.json") },
        { category: "runtime_resource", resourceType: "mcp_servers", effectiveId: "valid", absolutePath: source },
      ]));
      const result = roleMcpReader(db)("lead", "codex");
      expect(result.args.join(" ")).toContain("fixture-docs");
      expect(result.warnings).toContain("broken: role MCP declaration is unreadable; no servers configured.");
    } finally { db.close(); }
  });

  it("selecting two declarations supplies both maps in one variadic Claude option", () => {
    const root = mkdtempSync(path.join(tmpdir(), "role-mcp-many-")); roots.push(root);
    const first = path.join(root, "first.json"), second = path.join(root, "second.json");
    writeFileSync(first, JSON.stringify({ mcpServers: { first: { type: "stdio", command: "first-fixture" } } }));
    writeFileSync(second, JSON.stringify({ mcpServers: { second: { type: "stdio", command: "second-fixture" } } }));
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE node_startup_context(node_id TEXT, projection_entries_json TEXT)");
      db.prepare("INSERT INTO node_startup_context VALUES (?, ?)").run("lead", JSON.stringify([
        { category: "runtime_resource", resourceType: "mcp_servers", effectiveId: "first", absolutePath: first },
        { category: "runtime_resource", resourceType: "mcp_servers", effectiveId: "second", absolutePath: second },
      ]));
      const result = roleMcpReader(db)("lead", "claude-code");
      expect(result.args.filter(arg => arg === "--mcp-config")).toHaveLength(1);
      const servers = result.args.slice(1).flatMap(text => Object.values(JSON.parse(text).mcpServers));
      expect(servers).toEqual([
        { type: "stdio", command: "first-fixture" }, { type: "stdio", command: "second-fixture" },
      ]);
    } finally { db.close(); }
  });
});
