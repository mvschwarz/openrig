import { ANTHROPIC_PROFILE_ENV, OUTRANKING_TOKEN_ENV } from "./claude-credential-precedence.js";
import os from "node:os";
import path from "node:path";
import { readPlatformEnv } from "./platform-env.js";
import type Database from "better-sqlite3";
import { parseStoredSeatEnv, type SeatEnv } from "./seat-env.js";

/** The native variable that selects each runtime's home, and with it the account that home is logged in to. */
export const RUNTIME_HOME_VAR = { "claude-code": "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", pi: "PI_CODING_AGENT_DIR" } as const;
export type HomeRuntime = keyof typeof RUNTIME_HOME_VAR;

/** Provider environment excluded by an explicit isolated account-home selection. */
export const ACCOUNT_HOME_PROVIDER_ENV = [...OUTRANKING_TOKEN_ENV, ...ANTHROPIC_PROFILE_ENV, "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "OPENAI_PROJECT_ID", "AWS_BEARER_TOKEN_BEDROCK"] as const;

/** Additional provider keys excluded only when selecting a Pi account. */
export const PI_ACCOUNT_HOME_PROVIDER_ENV = ["OPENROUTER_API_KEY", "ZAI_API_KEY", "KIMI_API_KEY", "MINIMAX_API_KEY", "MISTRAL_API_KEY", "GEMINI_API_KEY"] as const;

export interface SeatRuntimeHome {
  /** The seat's own home: an absolute path its member, else its rig, declares in `env:`. */
  home?: string;
  source?: "member" | "rig" | "account-switch";
  /** A declared value that isn't an absolute path. It isn't used as the seat's home, and nothing is refused for it: the
   *  seat resolves as it did before, and status reports the value. */
  ignored?: { source: "member" | "rig"; value: string };
}

/** An explicit native account-home switch, scoped to the node's current runtime. */
export function seatAccountHome(db: Database.Database, nodeId: string | null | undefined, runtime: string): string | undefined {
  if (!nodeId) return undefined;
  const columns = db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === "account_home")) return undefined;
  const row = db.prepare("SELECT runtime, account_home FROM nodes WHERE id = ?").get(nodeId) as AccountHomeRow | undefined;
  return accountHomeOf(row, runtime);
}

type AccountHomeRow = { runtime: string | null; account_home: unknown };
type SeatEnvRow = { member: string | null; rig: string | null };

function accountHomeOf(row: AccountHomeRow | undefined, runtime: string): string | undefined {
  if (!row || row.runtime !== runtime || row.account_home == null) return undefined;
  if (typeof row.account_home !== "string" || !path.isAbsolute(row.account_home) || /[\0\r\n]/.test(row.account_home)) {
    throw new Error("The stored account-home selection is invalid; no fallback account was selected.");
  }
  return row.account_home;
}

function declaredRuntimeHome(row: SeatEnvRow | undefined, runtime: HomeRuntime): SeatRuntimeHome {
  const name = RUNTIME_HOME_VAR[runtime];
  for (const [source, json] of [["member", row?.member], ["rig", row?.rig]] as const) {
    const value = parseStoredSeatEnv(json)?.[name];
    if (value === undefined) continue;
    // The member's value shadows the rig's in the seat's environment, so the first declaration decides.
    return path.isAbsolute(value) ? { home: path.normalize(value), source } : { ignored: { source, value } };
  }
  return {};
}

/** A seat's own runtime home, read from its stored `env:` (member, then rig, as the launch merges them). It covers only
 *  the declaration: the daemon's explicit value and the native default stay with each caller, so a seat that declares
 *  nothing resolves exactly as before. A configured home names where the seat's runtime looks; it isn't proof of which
 *  login a running process uses. */
export function seatRuntimeHome(db: Database.Database, nodeId: string | null | undefined, runtime: HomeRuntime, ignoreAccountHome = false): SeatRuntimeHome {
  if (!nodeId) return {};
  const accountHome = ignoreAccountHome ? undefined : seatAccountHome(db, nodeId, runtime);
  if (accountHome) return { home: accountHome, source: "account-switch" };
  let row: SeatEnvRow | undefined;
  try {
    row = db.prepare(`SELECT n.env_json AS member, r.env_json AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`)
      .get(nodeId) as typeof row;
  } catch { return {}; } // A database from before seat env has no columns to read.
  return declaredRuntimeHome(row, runtime);
}

/** seatRuntimeHome for many seats at once: the rows of all the given nodes are read together, in two statements, and
 *  each seat's home is worked out from them when asked for, exactly as seatRuntimeHome works it out (an invalid stored
 *  account home throws then). For one read that lists many seats; the rows are as fresh as that read. */
export function seatRuntimeHomeReader(db: Database.Database, nodeIds: readonly string[]): (nodeId: string, runtime: HomeRuntime) => SeatRuntimeHome {
  const ids = JSON.stringify([...new Set(nodeIds)]);
  const columns = db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
  const accounts = columns.some(column => column.name === "account_home")
    ? new Map((db.prepare("SELECT id, runtime, account_home FROM nodes WHERE id IN (SELECT value FROM json_each(?))")
      .all(ids) as Array<AccountHomeRow & { id: string }>).map(row => [row.id, row]))
    : null;
  let envs: Map<string, SeatEnvRow> | null;
  try {
    envs = new Map((db.prepare(`SELECT n.id, n.env_json AS member, r.env_json AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id IN (SELECT value FROM json_each(?))`).all(ids) as Array<SeatEnvRow & { id: string }>).map(row => [row.id, row]));
  } catch { envs = null; } // A database from before seat env has no columns to read.
  return (nodeId, runtime) => {
    if (!nodeId) return {};
    const accountHome = accounts ? accountHomeOf(accounts.get(nodeId), runtime) : undefined;
    if (accountHome) return { home: accountHome, source: "account-switch" };
    return envs ? declaredRuntimeHome(envs.get(nodeId), runtime) : {};
  };
}

/** The home a seat's launches and OpenRig's readers use: its own, else the daemon's explicit value. Undefined means the
 *  runtime's native default, except Pi which keeps its managed seat login and never inherits the daemon home. */
export function effectiveRuntimeHome(db: Database.Database, nodeId: string | null | undefined, runtime: HomeRuntime,
  daemonHome: string | undefined, ignoreAccountHome = false): string | undefined {
  return seatRuntimeHome(db, nodeId, runtime, ignoreAccountHome).home ?? (runtime === "pi" ? undefined : daemonHome);
}

/** Every distinct home seats declare for a runtime (absolute values only), for readers that find a record by an id that is
 *  unique across homes, such as a Codex thread, without knowing which seat owns it. */
export function declaredRuntimeHomes(db: Database.Database, runtime: HomeRuntime): string[] {
  const name = RUNTIME_HOME_VAR[runtime];
  const homes = new Set<string>();
  try {
    const rows = db.prepare(`SELECT env_json FROM nodes WHERE env_json IS NOT NULL UNION ALL SELECT env_json FROM rigs WHERE env_json IS NOT NULL`)
      .all() as Array<{ env_json: string }>;
    for (const { env_json } of rows) {
      const value = parseStoredSeatEnv(env_json)?.[name];
      if (value && path.isAbsolute(value)) homes.add(path.normalize(value));
    }
  } catch { /* A database from before seat env has no columns to read. */ }
  try {
    for (const row of db.prepare("SELECT account_home FROM nodes WHERE runtime = ? AND account_home IS NOT NULL").all(runtime) as Array<{ account_home: string }>) {
      if (path.isAbsolute(row.account_home)) homes.add(row.account_home);
    }
  } catch { /* No account-home selections before the migration. */ }
  return [...homes];
}

/** A seat's env without a runtime-home variable whose value isn't an absolute path. OpenRig reports such a value as
 *  ignored, so the launch leaves it out too and the runtime resolves as if the seat declared none. */
export function withoutIgnoredRuntimeHomes(env: SeatEnv): SeatEnv {
  const out = { ...env };
  for (const name of [RUNTIME_HOME_VAR.codex, RUNTIME_HOME_VAR["claude-code"]]) {
    const value = out[name];
    if (value !== undefined && !path.isAbsolute(value)) delete out[name];
  }
  return out;
}

/** The own home of the seat whose current session has this name (its newest session row), or undefined. */
export function seatRuntimeHomeBySession(db: Database.Database, sessionName: string, runtime: HomeRuntime): string | undefined {
  let row: { node_id: string } | undefined;
  try {
    row = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(sessionName) as typeof row;
  } catch { return undefined; }
  return row ? seatRuntimeHome(db, row.node_id, runtime).home : undefined;
}

/** A stopped seat uses its configured home. A running seat needs a home observed on the same native process
 *  on both sides of the read; a next-launch selection is never evidence for it. Undefined home means native default. */
export type CodexObservationHome = { kind: "home" | "stopped"; home: string | undefined } | { kind: "unknown" };
/** Launch environments are immutable for a verified process. No failed or unverified capture is cached. */
export type CodexObservationHomeCache = Map<string, { identity: string; home: string }>;

export async function codexObservationHomeForSession(db: Database.Database, sessionName: string, io: {
  observe: (target: string, fresh?: boolean) => Promise<{ pid: number; fingerprint: string } | null>;
  readHome: (pid: number) => Promise<string | undefined>;
  cache?: CodexObservationHomeCache;
}): Promise<CodexObservationHome> {
  const unknown = (): CodexObservationHome => { io.cache?.delete(sessionName); return { kind: "unknown" }; };
  try {
    const current = () => db.prepare(`SELECT s.id, s.node_id, s.status, b.tmux_pane, b.tmux_session, b.id AS binding_id, b.updated_at AS binding_updated_at
      FROM sessions s LEFT JOIN bindings b ON b.node_id = s.node_id
      WHERE s.session_name = ? ORDER BY s.rowid DESC LIMIT 1`).get(sessionName) as
      { id: string; node_id: string; status: string; tmux_pane: string | null; tmux_session: string | null;
        binding_id: string | null; binding_updated_at: string | null } | undefined;
    const before = current();
    if (!before) return unknown();
    if (["exited", "superseded", "detached"].includes(before.status)) {
      io.cache?.delete(sessionName);
      return { kind: "stopped", home: seatRuntimeHomeBySession(db, sessionName, "codex") };
    }
    const target = before.tmux_pane ?? before.tmux_session;
    if (!target || before.tmux_session !== sessionName) return unknown();
    const first = await io.observe(target);
    if (!first) return unknown();
    const registration = JSON.stringify(before), identity = JSON.stringify([registration, first.pid, first.fingerprint]);
    const kept = io.cache?.get(sessionName);
    const home = kept?.identity === identity ? kept.home : await io.readHome(first.pid);
    const last = await io.observe(target, true), after = current();
    if (!home || !path.isAbsolute(home) || /[\0\r\n]/.test(home) || last?.fingerprint !== first.fingerprint
      || JSON.stringify(after) !== registration) return unknown();
    io.cache?.set(sessionName, { identity, home });
    return { kind: "home", home };
  } catch { return unknown(); }
}

/** A one-off launch env without the runtime-home variables. A seat's home comes only from its stored `env:`, which restore,
 *  handover and status all read, so a one-off value would put the seat on a home nothing else reports or keeps. */
export function withoutRuntimeHomes(env: SeatEnv): SeatEnv {
  const out = { ...env };
  for (const name of Object.values(RUNTIME_HOME_VAR)) delete out[name];
  return out;
}

/** The daemon-level Claude config root: `CLAUDE_CONFIG_DIR` when non-empty (resolved if relative), else `~/.claude`. */
export function daemonClaudeConfigDir(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
  const configured = readPlatformEnv(env, "CLAUDE_CONFIG_DIR");
  return configured ? path.resolve(configured) : path.join(homeDir, ".claude");
}

/** The Claude config root OpenRig reads for a seat: its own home when it declares one, else the daemon's selection, else
 *  `~/.claude`. */
export function claudeConfigRootFor(db: Database.Database, nodeId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
  return seatRuntimeHome(db, nodeId, "claude-code").home ?? readPlatformEnv(env, "CLAUDE_CONFIG_DIR") ?? path.join(homeDir, ".claude");
}
