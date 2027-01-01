// The text bridge's private config: which phone number belongs to which person (by alias), where the daemon and the
// phone hardware are, and the one-time join phrase. It is the ONLY place a phone number is kept: the daemon, its rows,
// receipts and logs, and the bridge's own state files see the alias only. So the file should be the owner's alone (0600),
// and the bridge warns when it isn't.
import { readFileSync, statSync, type Stats } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { writeTextAtomically } from "../atomic-text-write.js";

/** The daemon's relay handle pattern (human-registry.ts HANDLE_PATTERN): an alias is a binding's `handle=`. */
export const ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;
export const DEFAULT_POLL_SECONDS = 15;

export interface GlinetBackendConfig {
  kind: "glinet";
  /** The router's base URL on the LAN, for example http://<router-address>. The bridge POSTs JSON-RPC to `${url}/rpc`. */
  url: string;
  username: string;
  /** Absolute path to a file (0600) holding the router's admin password. */
  passwordFile: string;
  /** The modem's bus id as the router names it. */
  bus: string;
  pollSeconds: number;
}

export type BackendConfig = GlinetBackendConfig;

export interface TextBridgeConfig {
  /** The daemon's base URL. Loopback only: the daemon takes relay requests from a loopback peer only. */
  daemonUrl: string;
  /** Where the daemon POSTs outbound texts (OPENRIG_RELAY_URL points here). Loopback only. */
  listen: { host: string; port: number };
  /** The relay secrets file the daemon's relay binding names (OPENRIG_RELAY_OUTBOUND_TOKEN, OPENRIG_RELAY_INBOUND_TOKEN). */
  relayEnvFile: string;
  /** alias -> phone number. Private: never logged, never sent to the daemon. */
  people: Record<string, string>;
  /** A one-time join phrase: the first phone that texts it becomes `alias`, then the phrase is cleared. */
  join: { alias: string; phrase: string } | null;
  backend: BackendConfig;
  /** Where the bridge keeps its send log, seen log and its own log. */
  stateDir: string;
}

export type ConfigResult = { ok: true; config: TextBridgeConfig } | { ok: false; error: string };
/** A config read from its file: `warnings` says when the file isn't the owner's alone. */
export type LoadedConfig = { ok: true; config: TextBridgeConfig; warnings: string[] } | { ok: false; error: string };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** A phone number as the bridge compares it: spaces, dashes, dots and parentheses removed. No other guessing (a
 *  country code is not added or dropped), so a number matches only the way the person wrote it in the config. */
export function normalizeNumber(n: string): string {
  return n.replace(/[\s().-]/g, "");
}

/** The last two digits, the only part of a number the bridge ever writes to its log. */
export function numberTail(n: string): string {
  const digits = n.replace(/\D/g, "");
  return digits.length >= 2 ? digits.slice(-2) : "??";
}

/** Redact anything that looks like a phone number in text the bridge didn't compose (a backend's error message). */
export function redactNumbers(text: string): string {
  return text.replace(/\+?\d[\d\s().-]{5,}\d/g, (m) => `<number ending ${numberTail(m)}>`);
}

/** Loopback the way the daemon's relay URL rule reads it: 127.0.0.0/8, ::1 or localhost. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(h);
}

/** Null when `path` is a file only its owner can read or write; otherwise a warning that says so, with the fix. Only a
 *  warning, as the daemon gives for its relay secrets file (relay-config.ts): on a machine one person uses, nobody else
 *  reads the file, and refusing to start would only stop their texts. A file that can't be read at all is the caller's
 *  error. POSIX modes and owners don't apply on Windows, so there the check is skipped. */
export function privateFileProblem(path: string, label: string): string | null {
  let st: Stats;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  if (!st.isFile() || process.platform === "win32") return null;
  if ((st.mode & 0o077) !== 0) {
    return `${label} ${path} is mode 0${(st.mode & 0o777).toString(8)}; it holds private data, so make it the owner's alone: chmod 600 ${path}`;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return `${label} ${path} is owned by uid ${st.uid}, not by this user (uid ${uid})`;
  return null;
}

/** Validate a parsed config object. Error messages name aliases and fields, never a phone number. */
export function parseBridgeConfig(raw: unknown): ConfigResult {
  const fail = (error: string): ConfigResult => ({ ok: false, error });
  if (!isObj(raw)) return fail("the config must be a JSON object");

  if (!nonEmpty(raw.daemonUrl)) return fail("daemonUrl is required (the daemon's loopback URL, for example http://127.0.0.1:7433)");
  let daemon: URL;
  try {
    daemon = new URL(raw.daemonUrl);
  } catch {
    return fail("daemonUrl is not a valid URL");
  }
  if (daemon.protocol !== "http:" || daemon.username || daemon.password || !isLoopbackHost(daemon.hostname)) {
    return fail("daemonUrl must be an http URL on loopback (127.0.0.1, ::1 or localhost): the daemon takes relay requests from a loopback peer only");
  }
  const daemonUrl = `${daemon.protocol}//${daemon.host}${daemon.pathname.replace(/\/+$/, "")}`;

  if (!isObj(raw.listen)) return fail("listen is required: { host, port }");
  const host = raw.listen.host;
  const port = raw.listen.port;
  if (!nonEmpty(host) || !isLoopbackHost(host)) {
    return fail("listen.host must be loopback (127.0.0.1, ::1 or localhost): the daemon posts to a loopback relay URL only, and nothing else should reach the bridge");
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) return fail("listen.port must be a port number");

  if (!nonEmpty(raw.relayEnvFile) || !isAbsolute(raw.relayEnvFile)) return fail("relayEnvFile must be an absolute path to the relay secrets file");

  // No prototype: a lookup by an alias such as "constructor" must find nothing, not Object's own members.
  const people = Object.create(null) as Record<string, string>;
  if (raw.people !== undefined && raw.people !== null) {
    if (!isObj(raw.people)) return fail("people must be an object of alias -> phone number");
    const byNumber = new Map<string, string>();
    for (const [alias, number] of Object.entries(raw.people)) {
      if (!ALIAS_PATTERN.test(alias)) return fail(`people: alias '${alias}' must match ${ALIAS_PATTERN} (it is the relay binding's handle)`);
      if (!nonEmpty(number) || !/\d/.test(number)) return fail(`people: the number for '${alias}' must be a non-empty phone number string`);
      const key = normalizeNumber(number);
      const other = byNumber.get(key);
      if (other) return fail(`people: '${other}' and '${alias}' have the same phone number; one number can be one alias only`);
      byNumber.set(key, alias);
      people[alias] = number.trim();
    }
  }

  let join: TextBridgeConfig["join"] = null;
  if (raw.join !== undefined && raw.join !== null) {
    if (!isObj(raw.join) || !nonEmpty(raw.join.alias) || !nonEmpty(raw.join.phrase)) return fail("join must be { alias, phrase } or null");
    if (!ALIAS_PATTERN.test(raw.join.alias)) return fail(`join.alias '${raw.join.alias}' must match ${ALIAS_PATTERN}`);
    join = { alias: raw.join.alias, phrase: raw.join.phrase };
  }

  const b = raw.backend;
  if (!isObj(b)) return fail("backend is required: { kind: \"glinet\", url, username, passwordFile, bus, pollSeconds }");
  if (b.kind !== "glinet") return fail(`backend.kind '${String(b.kind)}' is not supported; this version has "glinet"`);
  if (!nonEmpty(b.url)) return fail("backend.url is required (the router's base URL)");
  try {
    const u = new URL(b.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return fail("backend.url must be http or https");
  } catch {
    return fail("backend.url is not a valid URL");
  }
  if (!nonEmpty(b.username)) return fail("backend.username is required");
  if (!nonEmpty(b.passwordFile) || !isAbsolute(b.passwordFile)) return fail("backend.passwordFile must be an absolute path (a 0600 file holding the router password)");
  if (!nonEmpty(b.bus)) return fail("backend.bus is required (the modem's bus id, as the router names it)");
  const pollSeconds = b.pollSeconds === undefined ? DEFAULT_POLL_SECONDS : b.pollSeconds;
  if (typeof pollSeconds !== "number" || !Number.isFinite(pollSeconds) || pollSeconds < 1) return fail("backend.pollSeconds must be a number of seconds, 1 or more");

  if (!nonEmpty(raw.stateDir) || !isAbsolute(raw.stateDir)) return fail("stateDir must be an absolute path");

  return {
    ok: true,
    config: {
      daemonUrl,
      listen: { host, port },
      relayEnvFile: raw.relayEnvFile,
      people,
      join,
      backend: { kind: "glinet", url: b.url.replace(/\/+$/, ""), username: b.username, passwordFile: b.passwordFile, bus: b.bus, pollSeconds },
      stateDir: raw.stateDir,
    },
  };
}

function readRawConfig(path: string): { ok: true; raw: Record<string, unknown> } | { ok: false; error: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, error: `config file ${path} can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    // The parser's message quotes the text around the error, which can be a phone number: keep only where it is.
    const at = /position \d+(?: \(line \d+ column \d+\))?/.exec((error as Error).message)?.[0];
    return { ok: false, error: `config file ${path} is not valid JSON${at ? ` (at ${at})` : ""}` };
  }
  if (!isObj(raw)) return { ok: false, error: `config file ${path} must hold a JSON object` };
  return { ok: true, raw };
}

const withPrivacyWarning = (parsed: ConfigResult, path: string): LoadedConfig => {
  if (!parsed.ok) return parsed;
  const problem = privateFileProblem(path, "config file");
  return { ...parsed, warnings: problem ? [problem] : [] };
};

/** Load the config, with a warning when anyone but its owner can read it. */
export function loadBridgeConfig(path: string): LoadedConfig {
  const abs = resolve(path);
  const read = readRawConfig(abs);
  if (!read.ok) return read;
  return withPrivacyWarning(parseBridgeConfig(read.raw), abs);
}

/** Change the config on disk: re-read it (keeping anything the person edited, and fields this version doesn't know),
 *  apply `change`, validate, and replace it atomically. The replacement keeps the file's owner-only mode. */
function rewriteConfig(path: string, change: (raw: Record<string, unknown>) => boolean | void): LoadedConfig {
  const abs = resolve(path);
  const read = readRawConfig(abs);
  if (!read.ok) return read;
  // `change` returns false to leave the file as it is.
  if (change(read.raw) === false) return withPrivacyWarning(parseBridgeConfig(read.raw), abs);
  const parsed = parseBridgeConfig(read.raw);
  if (!parsed.ok) return parsed;
  try {
    writeTextAtomically(abs, `${JSON.stringify(read.raw, null, 2)}\n`, "text bridge config");
  } catch (error) {
    return { ok: false, error: `config file ${abs} couldn't be saved (${(error as Error).message})` };
  }
  return withPrivacyWarning(parsed, abs);
}

/** The join phrase `matched` arrived from `number`: it is now `matched.alias` (an earlier alias for the same number is
 *  replaced), and the phrase is used up. If the file holds another phrase by now (the setup step saved a newer one), the
 *  file is left as it is and the result says `superseded`. */
export function recordJoinedPhone(path: string, matched: { alias: string; phrase: string }, number: string):
  LoadedConfig | { ok: false; superseded: true; error: string } {
  let superseded = false;
  const result = rewriteConfig(path, (raw) => {
    if (!isObj(raw.join) || raw.join.alias !== matched.alias || raw.join.phrase !== matched.phrase) {
      superseded = true;
      return false;
    }
    const alias = matched.alias;
    const people: Record<string, unknown> = isObj(raw.people) ? { ...raw.people } : {};
    const key = normalizeNumber(number);
    for (const [other, n] of Object.entries(people)) {
      if (typeof n === "string" && normalizeNumber(n) === key) delete people[other];
    }
    people[alias] = number;
    raw.people = people;
    raw.join = null;
  });
  return superseded ? { ok: false, superseded: true, error: "the join phrase was replaced" } : result;
}

/** Save a fresh join phrase for `alias` (the setup step), replacing any earlier unused one. */
export function setJoinPhrase(path: string, alias: string, phrase: string): LoadedConfig {
  return rewriteConfig(path, (raw) => {
    raw.join = { alias, phrase };
  });
}

/** The daemon's env-file syntax (slack/secrets.ts parseEnvFile): KEY=value lines, # comments, optional quotes. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const i = t.indexOf("=");
    const value = t.slice(i + 1).trim();
    const quote = value[0];
    out[t.slice(0, i).trim()] = value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
  }
  return out;
}

export interface RelayTokens {
  outboundToken: string;
  inboundToken: string;
  relayUrl: string | null;
  warnings: string[];
}

/** Read both relay tokens from the relay secrets file. Its permissions are warned about, as the daemon does. */
export function readRelayTokens(envFile: string, listen?: { host: string; port: number }): { ok: true; tokens: RelayTokens } | { ok: false; error: string } {
  let text: string;
  try {
    text = readFileSync(envFile, "utf8");
  } catch (error) {
    return { ok: false, error: `relay secrets file ${envFile} can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  }
  const env = parseEnvText(text);
  const outboundToken = (env.OPENRIG_RELAY_OUTBOUND_TOKEN ?? "").trim();
  const inboundToken = (env.OPENRIG_RELAY_INBOUND_TOKEN ?? "").trim();
  if (!outboundToken) return { ok: false, error: `relay secrets file ${envFile} has no OPENRIG_RELAY_OUTBOUND_TOKEN (the daemon uses it to post texts to the bridge)` };
  if (!inboundToken) return { ok: false, error: `relay secrets file ${envFile} has no OPENRIG_RELAY_INBOUND_TOKEN (the bridge uses it to post replies to the daemon)` };
  const warnings: string[] = [];
  const permission = privateFileProblem(envFile, "relay secrets file");
  if (permission) warnings.push(permission);
  if (outboundToken === inboundToken) warnings.push("OPENRIG_RELAY_OUTBOUND_TOKEN and OPENRIG_RELAY_INBOUND_TOKEN are the same; separate tokens are recommended");
  const relayUrl = (env.OPENRIG_RELAY_URL ?? "").trim() || null;
  if (relayUrl && listen && listen.port !== 0) {
    try {
      const u = new URL(relayUrl);
      const port = Number(u.port || 80);
      if (port !== listen.port || !isLoopbackHost(u.hostname)) {
        warnings.push(`OPENRIG_RELAY_URL (${relayUrl}) doesn't point at this bridge (${listen.host}:${listen.port}), so the daemon's texts won't reach it`);
      }
    } catch {
      warnings.push(`OPENRIG_RELAY_URL in ${envFile} is not a valid URL`);
    }
  }
  return { ok: true, tokens: { outboundToken, inboundToken, relayUrl, warnings } };
}

/** The router password: one line, in a file that should be the owner's alone (a warning says when it isn't). */
export function readPasswordFile(path: string): { ok: true; password: string; warnings: string[] } | { ok: false; error: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, error: `password file ${path} can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  }
  const password = text.replace(/\r?\n$/, "");
  if (!password) return { ok: false, error: `password file ${path} is empty` };
  if (/[\r\n]/.test(password)) return { ok: false, error: `password file ${path} must hold one line` };
  const problem = privateFileProblem(path, "password file");
  return { ok: true, password, warnings: problem ? [problem] : [] };
}
