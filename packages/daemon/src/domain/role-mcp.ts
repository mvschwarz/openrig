import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { ProjectionEntry } from "./projection-planner.js";
import { claudeMcpArgs, EMPTY_CLAUDE_MCP_CONFIG, type ClaudeMcp } from "./claude-mcp.js";
import { claudeExactOptionEnd } from "./native-process-lineage.js";
import { shellQuote } from "../adapters/shell-quote.js";

/** A profile selects this resource once, with runtime: "*". Native-only resources remain independent. */
export const ROLE_MCP_RESOURCE = "mcp_servers";
export type RoleMcpRuntime = "claude-code" | "codex";
export interface RoleMcpLaunch { args: string[]; warnings: string[] }
export type RoleMcpReader = (nodeId: string | undefined, runtime: RoleMcpRuntime, entries?: readonly ProjectionEntry[]) => RoleMcpLaunch;

/** A conservative transport budget, including quoting and all selected maps together, not a native server limit.
 * Leave headroom for the rest of the launch and its environment. Never dispatch a partial role configuration. */
export function claudeRoleMcpLaunchError(args: readonly string[], platform: NodeJS.Platform = process.platform): string | undefined {
  const budget = platform === "win32" ? 8 * 1024 : 64 * 1024;
  const bytes = args.reduce((total, arg) => total + Buffer.byteLength(shellQuote(arg), "utf8") + 1, 0);
  if (bytes > budget) return `Role MCP configuration exceeds the ${budget}-byte launch budget (${bytes} encoded bytes). Reduce the selected declarations before launching or restarting Claude. No role configuration was dispatched.`;
  return undefined;
}

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const serverSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stdio"), command: z.string().min(1), args: z.array(z.string()).optional(),
    env_vars: z.array(envName).optional() }).strict(),
  z.object({ type: z.literal("http"), url: z.string().url().regex(/^https?:\/\//), bearer_token_env_var: envName.optional(),
    headers_env: z.record(z.string().min(1), envName).optional() }).strict(),
]);
type Server = z.infer<typeof serverSchema>;
const documentSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()) }).strict();
const entrySchema = z.object({ category: z.literal("runtime_resource"), resourceType: z.literal(ROLE_MCP_RESOURCE),
  effectiveId: z.string(), absolutePath: z.string() }).passthrough();
const roleSelection = z.object({ category: z.literal("runtime_resource"), resourceType: z.literal(ROLE_MCP_RESOURCE) }).passthrough();

/** Only configuration and environment-variable names cross this boundary; no environment or auth record is read. */
function nativeServer(server: Server, runtime: RoleMcpRuntime): Record<string, unknown> {
  if (server.type === "stdio") {
    if (runtime === "codex") return { command: server.command, ...(server.args && { args: server.args }),
      ...(server.env_vars && { env_vars: server.env_vars }), enabled: true };
    return { type: "stdio", command: server.command, ...(server.args && { args: server.args }),
      ...(server.env_vars && { env: Object.fromEntries(server.env_vars.map(name => [name, `\${${name}}`])) }) };
  }
  if (runtime === "codex") return { url: server.url, enabled: true,
    ...(server.bearer_token_env_var && { bearer_token_env_var: server.bearer_token_env_var }),
    ...(server.headers_env && { env_http_headers: server.headers_env }) };
  const headers = Object.fromEntries(Object.entries(server.headers_env ?? {}).map(([key, name]) => [key, `\${${name}}`]));
  if (server.bearer_token_env_var) headers.Authorization = `Bearer \${${server.bearer_token_env_var}}`;
  return { type: "http", url: server.url, ...(Object.keys(headers).length && { headers }) };
}

// TOML basic strings use JSON escapes but also require DEL to be escaped, in keys as well as values.
const tomlString = (value: string): string => JSON.stringify(value).replace(/\x7f/g, "\\u007f");
function tomlValue(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(",")}]`;
  if (typeof value === "object" && value !== null) return `{${Object.entries(value).map(([key, item]) => `${tomlString(key)}=${tomlValue(item)}`).join(",")}}`;
  throw new Error("Unsupported native MCP configuration value");
}

/** Compile one explicitly selected declaration. Unsupported entries are named, never silently weakened. */
export function compileRoleMcp(input: { text: string; resourceId: string; runtime: RoleMcpRuntime }): RoleMcpLaunch {
  const warnings: string[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(input.text); }
  catch { return { args: [], warnings: [`${input.resourceId}: role MCP declaration is not valid JSON; no servers configured.`] }; }
  const document = documentSchema.safeParse(parsed);
  if (!document.success) return { args: [], warnings: [`${input.resourceId}: expected an object with mcpServers; no servers configured.`] };
  const servers: Record<string, Record<string, unknown>> = {};
  // The reserved resource namespace avoids merging role data into an owner's same-named native server table.
  const namespace = `openrig_${createHash("sha256").update(input.resourceId).digest("hex").slice(0, 12)}_`;
  for (const [name, value] of Object.entries(document.data.mcpServers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      warnings.push(`${input.resourceId}: a server name is unsupported; use letters, digits, underscores or hyphens.`);
      continue;
    }
    const result = serverSchema.safeParse(value);
    if (!result.success) {
      // Report field names, never supplied values or the parser's raw diagnostic.
      const fields = [...new Set(result.error.issues.flatMap(issue => issue.code === "unrecognized_keys"
        ? issue.keys : [String(issue.path[0] ?? "server")]))];
      warnings.push(`${input.resourceId}/${name}: unsupported or invalid role MCP setting (${fields.join(", ")}); server not configured. Use the runtime's own settings for native-only options.`);
      continue;
    }
    const alias = namespace + name;
    if (result.data.type === "http" && result.data.bearer_token_env_var
      && Object.keys(result.data.headers_env ?? {}).some(key => key.toLowerCase() === "authorization")) {
      warnings.push(`${input.resourceId}/${name}: conflicting authorization references; server not configured.`);
      continue;
    }
    if (result.data.type === "http") {
      const url = new URL(result.data.url);
      if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
        && (result.data.bearer_token_env_var || Object.keys(result.data.headers_env ?? {}).length)) {
        warnings.push(`${input.resourceId}/${name}: referenced credential/header values are sent unencrypted unless the network itself is encrypted, such as a tailnet; use https:// otherwise. Server remains configured.`);
      }
    }
    servers[alias] = nativeServer(result.data, input.runtime);
    warnings.push(`${input.resourceId}/${name}: declared as ${alias} for ${input.runtime}; connection and authentication are not verified by configuration delivery.`);
  }
  if (!Object.keys(servers).length) return { args: [], warnings };
  const args = input.runtime === "claude-code"
    ? ["--mcp-config", JSON.stringify({ mcpServers: servers })]
    : Object.entries(servers).flatMap(([name, server]) => ["-c", `mcp_servers.${name}=${tomlValue(server)}`]);
  return { args, warnings };
}

/** MCP option values only, following the exact-argv grammar so another option's value stays opaque. */
function claudeMcpOptions(args: string[]): { configs: string[]; strict: string[] } {
  const configs: string[] = [], strict: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "--") break;
    if (arg === "--strict-mcp-config" || arg.startsWith("--strict-mcp-config=")) { strict.push(arg); continue; }
    if (arg === "--mcp-config" || arg.startsWith("--mcp-config=")) {
      if (arg !== "--mcp-config") configs.push(arg.slice("--mcp-config=".length));
      while (at + 1 < args.length && !args[at + 1]!.startsWith("-")) configs.push(args[++at]!);
      continue;
    }
    const end = claudeExactOptionEnd(args, at);
    if (end === null) break;
    if (end !== undefined) at = end;
  }
  return { configs, strict };
}

/** Compare only MCP options: moving the same options past --model is not a configuration change. */
export function claudeMcpConfiguration(args: string[]): string {
  return JSON.stringify(claudeMcpOptions(args));
}

/** A warning only: unmarked native arguments never establish OpenRig ownership. */
export function legacyClaudeMcpOptOutWarning(args: string[], optOut?: ClaudeMcp, previousOpenrigOptOut?: true): string | undefined {
  if (optOut || previousOpenrigOptOut) return undefined;
  const { configs, strict } = claudeMcpOptions(args);
  if (!strict.some(arg => arg === "--strict-mcp-config" || arg === "--strict-mcp-config=true")) return undefined;
  const empty = configs.some(value => {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return false; }
    const document = documentSchema.safeParse(parsed);
    return document.success && Object.keys(document.data.mcpServers).length === 0;
  });
  return empty ? "Claude's unmarked --strict-mcp-config with an empty MCP map was kept. It may come from an older OpenRig opt-out. Stop the seat with rig seat stop, then launch it with rig launch to rebuild arguments from current settings; with resumable history this keeps the same conversation. An in-place restart keeps these unmarked arguments." : undefined;
}

/** Refresh only reserved role maps in captured Claude arguments. Native files and unrelated inline servers stay intact. */
export function reconcileClaudeRoleMcp(args: string[], current: string[], optOut?: ClaudeMcp, previousOpenrigOptOut?: true): string[] {
  const kept: string[] = [], configs: string[] = [];
  let positional: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "--") { positional = args.slice(at); break; }
    if ((optOut || previousOpenrigOptOut) && (arg === "--strict-mcp-config" || arg.startsWith("--strict-mcp-config="))) continue;
    if (arg !== "--mcp-config" && !arg.startsWith("--mcp-config=")) {
      const end = claudeExactOptionEnd(args, at);
      if (end === null) { kept.push(...args.slice(at)); break; }
      if (end === undefined) kept.push(arg);
      else { kept.push(...args.slice(at, end + 1)); at = end; }
      continue;
    }
    const values = arg === "--mcp-config" ? [] : [arg.slice("--mcp-config=".length)];
    while (at + 1 < args.length && !args[at + 1]!.startsWith("-")) values.push(args[++at]!);
    if (optOut) continue;
    for (const value of values) {
      if (previousOpenrigOptOut && value === EMPTY_CLAUDE_MCP_CONFIG) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { configs.push(value); continue; }
      const map = z.object({ mcpServers: z.record(z.string(), z.unknown()) }).passthrough().safeParse(parsed);
      if (!map.success) { configs.push(value); continue; }
      const servers = Object.fromEntries(Object.entries(map.data.mcpServers).filter(([name]) => !/^openrig_[a-f0-9]{12}_/.test(name)));
      if (Object.keys(servers).length === Object.keys(map.data.mcpServers).length) configs.push(value);
      else if (Object.keys(servers).length || Object.keys(map.data).length > 1) configs.push(JSON.stringify({ ...map.data, mcpServers: servers }));
    }
  }
  if (optOut) return [...kept, ...claudeMcpArgs(optOut), ...positional];
  configs.push(...current.slice(1));
  return [...kept, ...(configs.length ? ["--mcp-config", ...configs] : []), ...positional];
}

/** Ordinary launches read the saved selection; a staged switch supplies its target selection without persisting it. */
export function roleMcpReader(db: Database.Database): RoleMcpReader {
  return (nodeId, runtime, targetEntries) => {
    let entries: unknown = targetEntries;
    if (targetEntries === undefined) {
      if (!nodeId) return { args: [], warnings: [] };
      const row: unknown = db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?").get(nodeId);
      const saved = z.object({ projection_entries_json: z.string() }).safeParse(row);
      if (row === undefined) return { args: [], warnings: [] };
      try { entries = saved.success ? JSON.parse(saved.data.projection_entries_json) : null; }
      catch { entries = null; }
    }
    const selection = z.array(z.unknown()).safeParse(entries);
    if (!selection.success) return { args: [], warnings: ["Role MCP selection could not be read; no role servers configured."] };
    const args: string[] = [], warnings: string[] = [];
    for (const value of selection.data) {
      if (!roleSelection.safeParse(value).success) continue;
      const selected = entrySchema.safeParse(value);
      if (!selected.success) { warnings.push("A selected role MCP declaration is malformed; no servers configured for it."); continue; }
      const entry = selected.data;
      let text: string;
      try { text = readFileSync(entry.absolutePath, "utf8"); }
      catch { warnings.push(`${entry.effectiveId}: role MCP declaration is unreadable; no servers configured.`); continue; }
      const compiled = compileRoleMcp({ text, resourceId: entry.effectiveId, runtime });
      // Claude's option is variadic. One option carries every selected map, rather than relying on repeated-option precedence.
      if (runtime === "claude-code" && compiled.args.length) {
        if (!args.length) args.push("--mcp-config");
        args.push(...compiled.args.slice(1));
      } else args.push(...compiled.args);
      warnings.push(...compiled.warnings);
    }
    return { args, warnings };
  };
}
