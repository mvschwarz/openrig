import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { StudioStaysOff } from "./studio-startup.js";

/** What a Studio environment file (studio.environment_file) sets up in front of the managed Studio. Only these keys are read;
 *  Core checks each one before Studio starts, and a file that fails any check keeps Studio off (StudioStaysOff). */
export interface StudioEnvironment {
  /** The file it was read from, for status lines. */
  file: string;
  /** The door: a server hooks module (the Studio SDK's contract/server-hooks.md), its real path (links resolved), checked: a regular
   *  file, not world-writable, owned by this user or root. The UI and the SDK both load it. */
  door: string;
  /** The UI's declared loopback port: a stable endpoint a deployment's tunnel or proxy points at. Absent, Core chooses and saves
   *  one as without a file (kept across restarts while free, moved once when taken); declared, it never moves, and a taken one keeps
   *  Studio off saying so. */
  port?: number;
  /** Extra https origins the UI accepts as Host and Origin, each exactly `https://host[:port]`. */
  origins: string[];
  /** The UI's preview slots (1 to 8, distinct ports from 1024 to 65535, never the UI's own), in place of the ones Core places beside the
   *  UI port: each a port, and optionally the https origin a preview on it is reached at (a door's own name for it, through
   *  its tunnel); without one, a slot opens at its loopback address or the owner's Serve address. */
  previews?: Array<{ port: number; origin?: string }>;
  /** Passed into the UI's config as the UI reads them (host.mjs accountLink, machinePageOf, network). Behind a door the shell
   *  Terminal is always off (environmentFileUiConfig), so there's no setting for it. */
  account?: { url: string; workspace?: string };
  machinePage?: { studio: string };
  network?: false | { module: string; binding?: string };
  /** Where the door signs a person out, for the account menu's Sign out: a path on the Studio's own origin ("/…") that the page POSTs
   *  to, or an https URL. Without it the menu has no Sign out. */
  signOut?: string;
  /** Where people are invited, for the account menu's Invite people: an https URL or a path on the Studio's own origin. */
  invite?: string;
  /** How long the door may take to decide a request before the UI refuses it with 503, in milliseconds: a whole number from
   *  DOOR_TIMEOUT_MIN_MS to DOOR_TIMEOUT_MAX_MS. Absent, the UI's own bound (2 seconds). */
  doorTimeoutMs?: number;
  /** false: this Studio leaves its Press duties (the scheduled posts and the front page) alone, because another Studio on the same
   *  machine performs them. Absent, the UI's default: it performs them. */
  pressDuties?: boolean;
}

export const STUDIO_ENVIRONMENT_KEYS = ["door", "port", "origins", "previews", "account", "machinePage", "network", "signOut", "invite", "doorTimeoutMs", "pressDuties"] as const;
/** The door timeout a file may set, in milliseconds. */
export const DOOR_TIMEOUT_MIN_MS = 500;
export const DOOR_TIMEOUT_MAX_MS = 30_000;
const MAX_FILE_BYTES = 64 * 1024;
const UNSET = 'rig config set studio.environment_file ""';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One https origin, exactly as a browser sends it: scheme, host and optional port, nothing else. */
export function httpsOrigin(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  let u: URL;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.origin !== v) return null;
  return u.origin;
}

/** The admission module's file, checked: an absolute path to a readable regular file (after resolving links). The operator chose this
 *  module on purpose, so its owner and modes never stop Studio: a file another user owns, or one every user (or every user's folder) can
 *  write, is a warning, said once at start, and Studio runs. Answers its real path and any warnings, or a reason it can't be used. */
export async function checkDoorModule(file: string, uid: number | undefined = process.getuid?.()): Promise<{ ok: true; real: string; warnings: string[] } | { ok: false; why: string }> {
  if (!path.isAbsolute(file)) return { ok: false, why: `door must be an absolute path to an ES module, got ${JSON.stringify(file)}` };
  let real: string;
  try { real = await fs.realpath(file); } catch { return { ok: false, why: `the door module ${file} can't be read` }; }
  const st = await fs.stat(real).catch(() => null);
  if (!st || !st.isFile()) return { ok: false, why: `the door module ${file} isn't a regular file` };
  // A file this process can't read (mode 000, say) passes the checks above and then fails to load: refused here, by the same words.
  if (!(await fs.access(real, fsConstants.R_OK).then(() => true, () => false))) return { ok: false, why: `the door module ${file} can't be read` };
  const warnings: string[] = [];
  if (st.mode & 0o002) warnings.push(`the door module ${file} is writable by every user on this computer`);
  if (uid !== undefined && st.uid !== uid && st.uid !== 0) warnings.push(`the door module ${file} belongs to another user`);
  const dir = await fs.stat(path.dirname(real)).catch(() => null);
  if (dir && (dir.mode & 0o002) && !(dir.mode & 0o1000)) warnings.push(`the door module's folder ${path.dirname(real)} is writable by every user on this computer`);
  return { ok: true, real, warnings };
}

/** Reads and checks a Studio environment file. Unknown keys are ignored, each with one log line. A file that can't be read, isn't a
 *  JSON object, has no door, or fails any check throws StudioStaysOff with the reason, so Studio stays off rather than start without
 *  the admission it was set up with. */
export async function readStudioEnvironment(file: string, { uid = process.getuid?.(), log = (line: string) => console.warn(line) }: {
  uid?: number; log?: (line: string) => void;
} = {}): Promise<StudioEnvironment> {
  const off = (why: string) => new StudioStaysOff(`Studio's environment file (${file}) ${why}, so Studio stays off. Fix the file, or unset it to run the local Studio`, UNSET);
  if (!path.isAbsolute(file)) throw off("isn't an absolute path");
  let text: string;
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw off("isn't a regular file");
    if (st.size > MAX_FILE_BYTES) throw off(`is larger than ${MAX_FILE_BYTES} bytes`);
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error instanceof StudioStaysOff) throw error;
    throw off(`can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw off("isn't valid JSON"); }
  if (!isObject(raw)) throw off("isn't a JSON object");
  for (const key of Object.keys(raw)) {
    if (!(STUDIO_ENVIRONMENT_KEYS as readonly string[]).includes(key)) log(`[studio] environment file ${file}: ignoring unknown key ${JSON.stringify(key)}`);
  }

  if (raw.door === undefined) throw off("names no door (a server hooks module), and Studio never runs from it without one");
  if (typeof raw.door !== "string") throw off("has a door that isn't a path");
  const door = await checkDoorModule(raw.door, uid);
  if (!door.ok) throw off(`has an unusable door: ${door.why}`);
  for (const w of door.warnings) log(`[studio] environment file ${file}: warning: ${w}`);
  const env: StudioEnvironment = { file, door: door.real, origins: [] };

  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || (raw.port as number) < 1024 || (raw.port as number) > 65535) throw off("has a port that isn't a whole number from 1024 to 65535");
    env.port = raw.port as number;
  }
  if (raw.origins !== undefined) {
    if (!Array.isArray(raw.origins)) throw off("has origins that aren't a list");
    for (const o of raw.origins) {
      const origin = httpsOrigin(o);
      if (!origin) throw off(`has an origin that isn't exactly https://host[:port] (${JSON.stringify(o)})`);
      if (!env.origins.includes(origin)) env.origins.push(origin);
    }
  }
  if (raw.previews !== undefined) {
    // Each slot: a port, or { port, origin } with the https origin a preview on it is reached at (exactly https://host[:port]).
    const given = raw.previews;
    const port = (p: unknown) => Number.isInteger(p) && (p as number) >= 1024 && (p as number) <= 65535;
    const slot = (v: unknown): { port: number; origin?: string } | null => {
      if (port(v)) return { port: v as number };
      if (!isObject(v) || !port(v.port)) return null;
      if (v.origin === undefined) return { port: v.port as number };
      const origin = httpsOrigin(v.origin);
      return origin ? { port: v.port as number, origin } : null;
    };
    const slots = Array.isArray(given) ? given.map(slot) : [];
    if (!Array.isArray(given) || given.length < 1 || given.length > 8 || slots.some((s) => s === null)) {
      throw off("has previews that aren't a list of 1 to 8 slots, each a port from 1024 to 65535 or { port, origin } with an https origin");
    }
    const ports = slots.map((s) => s!.port);
    if (new Set(ports).size !== ports.length) throw off("lists a preview port more than once");
    if (env.port !== undefined && ports.includes(env.port)) throw off(`lists the UI's own port ${env.port} among its previews`);
    env.previews = slots as Array<{ port: number; origin?: string }>;
  }
  if (raw.account !== undefined) {
    const a = raw.account;
    if (!isObject(a) || !httpsUrl(a.url) || (a.workspace !== undefined && typeof a.workspace !== "string")) throw off("has an account that isn't { url: \"https://…\", workspace? }");
    env.account = { url: a.url as string, ...(typeof a.workspace === "string" ? { workspace: a.workspace } : {}) };
  }
  if (raw.machinePage !== undefined) {
    const m = raw.machinePage;
    if (!isObject(m) || Object.keys(m).some(k => k !== "studio") || !httpsUrl(m.studio) || (m.studio as string).includes("#")) throw off("has a machinePage that isn't { studio: \"https://…\" }");
    env.machinePage = { studio: m.studio as string };
  }
  if (raw.network !== undefined) {
    const n = raw.network;
    if (n === false) env.network = false;
    else if (isObject(n) && typeof n.module === "string" && /^modules\/[a-z0-9/_-]+\.mjs$/.test(n.module) && !n.module.includes("..")
      && (n.binding === undefined || typeof n.binding === "string")) env.network = { module: n.module, ...(typeof n.binding === "string" ? { binding: n.binding } : {}) };
    else throw off("has a network that isn't false or { module: \"modules/….mjs\", binding? }");
  }
  for (const key of ["signOut", "invite"] as const) {
    if (raw[key] === undefined) continue;
    const link = doorLink(raw[key]);
    // A link the page can't use (http://, javascript:, relative, "https:host/…" without its //, a user name, spaces, too long, not a
    // string) is dropped with a warning, and Studio starts: the page and the host leave a bad door link out too, so an optional link is
    // never a reason to keep a whole Studio off behind its door.
    if (!link) {
      // The value as written, but with nothing that may be a secret, since logs get pasted. On the raw text, before any quoting (so a
      // quote can't stop it), only what is both after the last "@" and before the first "?" or "#" is shown: everything before the "@"
      // becomes "***" (a user name and password, whatever they hold; a scheme before it goes too), and everything from the "?" or "#" on
      // becomes "?…" (a query's token, key or signature). An "@" after the "?" or "#" leaves nothing that is surely neither, so none of
      // the value is shown.
      const v = raw[key];
      const text = typeof v === "string" ? v : (() => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } })();
      const at = text.lastIndexOf("@"), q = text.search(/[?#]/);
      const masked = at < 0 ? (q < 0 ? text : `${text.slice(0, q)}?…`) : q < 0 ? `***@${text.slice(at + 1)}` : at < q ? `***@${text.slice(at + 1, q)}?…` : "***@…";
      const shown = typeof v === "string" ? JSON.stringify(masked) : masked;
      log(`[studio] environment file ${file}: warning: the ${key} ${shown.length > 120 ? `${shown.slice(0, 117)}...` : shown} isn't a path on the Studio's own address ("/…") or an https URL ("https://…"), so it's dropped`);
      continue;
    }
    env[key] = link;
  }
  if (raw.doorTimeoutMs !== undefined) {
    const ms = raw.doorTimeoutMs;
    // Optional, as the door links are: one it can't use is dropped with a warning naming the rule, and Studio starts with the UI's own
    // bound. The value isn't shown (a setting holding something else could hold anything).
    if (!Number.isInteger(ms) || (ms as number) < DOOR_TIMEOUT_MIN_MS || (ms as number) > DOOR_TIMEOUT_MAX_MS) {
      log(`[studio] environment file ${file}: warning: the doorTimeoutMs isn't a whole number of milliseconds from ${DOOR_TIMEOUT_MIN_MS} to ${DOOR_TIMEOUT_MAX_MS}, so it's left out`);
    } else env.doorTimeoutMs = ms as number;
  }
  if (raw.pressDuties !== undefined) {
    if (typeof raw.pressDuties !== "boolean") log(`[studio] environment file ${file}: warning: the pressDuties isn't true or false, so it's left out`);
    else env.pressDuties = raw.pressDuties;
  }
  return env;
}

/** A link the door handles (signOut, invite): a path on the Studio's own origin ("/…", never "//…"), or an https URL with no user name or
 *  password; no spaces, backslashes or control characters, at most 2048 characters. The Studio UI checks it the same way (host.mjs doorLinkOf). */
export function doorLink(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(v)) return null;
  if (v.startsWith("/")) return v.startsWith("//") ? null : v;
  // Written as an https URL ("https://…"): "https:host/…" parses, yet a browser reads it as a path on the Studio.
  if (!/^https:\/\//i.test(v)) return null;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password ? v : null; } catch { return null; }
}

/** An https URL with no user name or password in it. */
function httpsUrl(v: unknown): boolean {
  if (typeof v !== "string") return false;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password; } catch { return false; }
}
