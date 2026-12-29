// The Codex home OpenRig keeps for the Codex seats it starts, so OpenRig's hooks, team plugin and MCP settings land there
// and not in the person's own Codex home. A new seat records it in its member `env:` (CODEX_HOME), the slot every launch,
// restore, handover and reader already follows. The seats use the person's own sign-in through a link to the person's
// auth.json (never a copy, and the file is never opened), and the home starts with only the sign-in, provider, model,
// reasoning and permission settings carried from the person's config, once. When the sign-in can't be shared that way, the seat keeps the person's
// home, as before, and OpenRig says so: nothing is refused for it.
import fs from "node:fs";
import nodePath from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { SeatEnv } from "./seat-env.js";

/** The folder, inside the OpenRig home, that the Codex seats OpenRig starts use as their Codex home by default. */
export const MANAGED_CODEX_HOME_DIR = "codex-home";
/** Beside the managed home's auth.json while it is OpenRig's link: the file it points at. Codex's file store writes a
 *  refreshed sign-in to the file the link points at and leaves the link in place: from 0.167.0 it follows the link and
 *  replaces that file in one step (login/src/auth/storage_file.rs `resolve_auth_file`, openai/codex#58251); before that
 *  it opened auth.json for writing, which follows a link and rewrites the file in place (`FileAuthStorage::save`, read at
 *  rust-v0.162.1 and rust-v0.166.0). */
export const MANAGED_AUTH_LINK_MARKER = ".openrig-auth-link";

/** The settings carried from the person's Codex config into a new managed home: the sign-in and provider, the model and
 *  reasoning effort they chose, and their native permission choices (approval and sandbox), so a seat with no OpenRig
 *  permission selection behaves as it did in their home. Only these, as written, and only once. */
export const CARRIED_CODEX_SETTINGS = ["model_provider", "model", "model_reasoning_effort", "forced_login_method",
  "forced_chatgpt_workspace_id", "chatgpt_base_url", "approval_policy", "sandbox_mode"] as const;

export function managedCodexHomePath(openrigHome: string): string {
  return nodePath.join(nodePath.resolve(openrigHome), MANAGED_CODEX_HOME_DIR);
}

/** Whether `home` is the managed home of this OpenRig home, compared by value. */
export function isManagedCodexHome(home: string | null | undefined, openrigHome: string): boolean {
  return typeof home === "string" && nodePath.isAbsolute(home) && nodePath.resolve(home) === managedCodexHomePath(openrigHome);
}

/** What's at a path, without following a link. */
export type EntryKind = "absent" | "file" | "link" | "directory" | "other";

/** The reads the sharing check makes: a file's text (undefined when absent; throws when unreadable) and an entry's kind
 *  (throws when it can't be told). Nothing here opens auth.json. */
export interface CodexHomeReads {
  read(path: string): string | undefined;
  kind(path: string): EntryKind;
}

export const nodeCodexHomeReads: CodexHomeReads = {
  read: (path) => {
    try { return fs.readFileSync(path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  },
  kind: (path) => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent"; throw error; }
    return stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
  },
};

/** Whether a new Codex home can use the person's sign-in through a link to their auth.json, and why not when it can't. */
export type CodexSignInSharing = { share: true } | { share: false; why: string };

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The provider settings whose values Codex itself keeps secret (RedactedString in its ModelProviderInfo, rust-v0.171.0). */
export const CODEX_PROVIDER_SECRET_KEYS = ["experimental_bearer_token", "http_headers", "query_params", "model_catalog_url"] as const;

/** The selected provider's settings that hold a secret, by name only, when the person's config carries one into a
 *  managed home: what's said about that one-time copy, never the values. */
export function carriedProviderSecrets(personalConfig: string | undefined): { provider: string; keys: string[] } | undefined {
  if (personalConfig === undefined) return undefined;
  let doc: unknown;
  try { doc = parseToml(personalConfig); } catch { return undefined; }
  if (!isTable(doc)) return undefined;
  const provider = doc["model_provider"], providers = doc["model_providers"];
  if (typeof provider !== "string" || !isTable(providers) || !isTable(providers[provider])) return undefined;
  const table = providers[provider];
  const keys = CODEX_PROVIDER_SECRET_KEYS.filter((key) => table[key] !== undefined);
  return keys.length > 0 ? { provider, keys } : undefined;
}

/** Read one config layer: its table, absent, or why it can't be used. */
function readLayer(reads: CodexHomeReads, path: string): { doc?: Record<string, unknown> } | { why: string } {
  let text: string | undefined;
  try { text = reads.read(path); }
  catch (error) { return { why: `OpenRig couldn't read ${path} (${(error as Error).message.split("\n")[0]}), so it can't tell where Codex keeps the sign-in` }; }
  if (text === undefined) return {};
  try {
    const doc = parseToml(text);
    return isTable(doc) ? { doc } : { why: `${path} isn't a TOML table, so OpenRig can't tell where Codex keeps the sign-in` };
  } catch { return { why: `${path} can't be read as TOML, so OpenRig can't tell where Codex keeps the sign-in` }; }
}

function storeWhy(mode: unknown, where: string): string | undefined {
  if (mode === undefined || mode === "file") return undefined;
  if (mode === "keyring") return `Codex keeps the sign-in in the system keyring (cli_auth_credentials_store = "keyring" in ${where}), where it's filed under the Codex home's own path, so another Codex home can't share it`;
  if (mode === "auto") return `Codex may keep the sign-in in the system keyring (cli_auth_credentials_store = "auto" in ${where}), where it's filed under the Codex home's own path, so another Codex home couldn't be sure to share it`;
  if (mode === "ephemeral") return `Codex keeps the sign-in only in memory (cli_auth_credentials_store = "ephemeral" in ${where}), so there's no sign-in file to share`;
  return `${where} sets cli_auth_credentials_store to ${JSON.stringify(mode)}, which OpenRig doesn't know how to share`;
}

/**
 * Whether the person's Codex home (`personalHome`, their ~/.codex) keeps its sign-in in a file another home can link to.
 * It reads the config layers Codex reads for that (the system config, the person's config, the legacy managed config and
 * the requirements files in `systemDir`) and whether auth.json is a file or a link, never its contents. An answer it can't
 * be sure of is "don't share", with the reason: the seat then keeps the person's home, as before. MDM and cloud-managed
 * requirements aren't visible here.
 */
export function codexSignInSharing(personalHome: string, reads: CodexHomeReads = nodeCodexHomeReads, systemDir = "/etc/codex"): CodexSignInSharing {
  const userPath = nodePath.join(personalHome, "config.toml");
  const user = readLayer(reads, userPath);
  if ("why" in user) return { share: false, why: user.why };
  if (user.doc && Object.hasOwn(user.doc, "profile")) {
    return { share: false, why: `${userPath} selects the profile ${JSON.stringify(user.doc["profile"])} (profile = ...), whose sign-in and provider settings OpenRig doesn't carry to another Codex home` };
  }
  // Requirements set the store for every Codex home; the legacy managed config is read as requirements too.
  for (const name of ["requirements.toml", "managed_config.toml"]) {
    const path = nodePath.join(systemDir, name);
    const layer = readLayer(reads, path);
    if ("why" in layer) return { share: false, why: layer.why };
    const forced = layer.doc?.["cli_auth_credentials_store"];
    if (forced !== undefined && forced !== "file") {
      return { share: false, why: `${path} sets cli_auth_credentials_store = ${JSON.stringify(forced)} for every Codex home, so another Codex home can't share the sign-in through a file` };
    }
  }
  // The store a Codex in the person's home uses: the legacy managed config over theirs, theirs over the system config.
  const system = readLayer(reads, nodePath.join(systemDir, "config.toml"));
  if ("why" in system) return { share: false, why: system.why };
  const managed = readLayer(reads, nodePath.join(systemDir, "managed_config.toml"));
  const layers: Array<[Record<string, unknown> | undefined, string]> = [
    ["doc" in managed ? managed.doc : undefined, nodePath.join(systemDir, "managed_config.toml")],
    [user.doc, userPath], [system.doc, nodePath.join(systemDir, "config.toml")]];
  for (const [doc, where] of layers) {
    if (!doc || !Object.hasOwn(doc, "cli_auth_credentials_store")) continue;
    const why = storeWhy(doc["cli_auth_credentials_store"], where);
    if (why) return { share: false, why };
    break;
  }
  const auth = nodePath.join(personalHome, "auth.json");
  let kind: EntryKind;
  try { kind = reads.kind(auth); }
  catch (error) { return { share: false, why: `OpenRig couldn't tell what ${auth} is (${(error as Error).message.split("\n")[0]})` }; }
  // No sign-in yet links too: it resolves once the person signs in, in their own home.
  if (kind === "absent" || kind === "file" || kind === "link") return { share: true };
  return { share: false, why: `${auth} isn't a file or a link, so the seats can't use it as their sign-in` };
}

/** The first config.toml of a managed home: the file store for the sign-in, and the carried settings, with a header that
 *  says where they came from and that later changes there aren't copied. */
export function managedCodexConfig(personalConfig: string | undefined, personalHome: string): string {
  let doc: Record<string, unknown> = {};
  if (personalConfig !== undefined) {
    try { const parsed = parseToml(personalConfig); if (isTable(parsed)) doc = parsed; } catch { /* nothing carried */ }
  }
  const carried: Record<string, unknown> = { cli_auth_credentials_store: "file" };
  for (const key of CARRIED_CODEX_SETTINGS) if (doc[key] !== undefined) carried[key] = doc[key];
  const provider = doc["model_provider"], providers = doc["model_providers"];
  if (typeof provider === "string" && isTable(providers) && isTable(providers[provider])) {
    carried["model_providers"] = { [provider]: providers[provider] };
  }
  // The workspace-write sandbox's own settings (writable roots, network access, the tmp folders), when they're a table.
  if (isTable(doc["sandbox_workspace_write"])) carried["sandbox_workspace_write"] = doc["sandbox_workspace_write"];
  const source = nodePath.join(personalHome, "config.toml");
  const secrets = carriedProviderSecrets(personalConfig);
  return [
    "# OpenRig's own Codex home, for the Codex seats OpenRig starts. Your own Codex sessions don't read it.",
    `# OpenRig wrote this file once, when it made this home, with only the sign-in, provider, model, reasoning and permission settings from`,
    `# ${source}. Later changes there aren't copied here. auth.json here is a link to`,
    `# ${nodePath.join(personalHome, "auth.json")}, so these seats use your sign-in.`,
    ...(secrets ? [`# Your provider ${JSON.stringify(secrets.provider)} settings hold values Codex keeps secret (${secrets.keys.join(", ")}): they're`,
      "# copied as written, and OpenRig wrote this file readable only by you (0600)."] : []),
    "",
    stringifyToml(carried),
    "",
  ].join("\n");
}

/** What preparing the managed home found for its sign-in: OpenRig's link, a login of the home's own (a sign-in or a
 *  switch made there), or a link OpenRig didn't make. Only OpenRig's own link is ever made or replaced. */
export type ManagedCodexHomePrepared = { ok: true; signIn: "linked" | "own" | "other_link" } | { ok: false; why: string };

/**
 * Make the managed home ready for a Codex launch: the folder (0700), its config.toml when it has none (0600, written
 * once), and auth.json as a link to the person's, with a marker that says the link is OpenRig's (written first, so a
 * stop between the two is finished by the next call). A file or a link that isn't OpenRig's is left as it is. Safe to
 * call again; it changes nothing once the home is ready.
 */
export function prepareManagedCodexHome(home: string, personalHome: string, reads: CodexHomeReads = nodeCodexHomeReads): ManagedCodexHomePrepared {
  const auth = nodePath.join(home, "auth.json"), marker = nodePath.join(home, MANAGED_AUTH_LINK_MARKER);
  const target = nodePath.join(personalHome, "auth.json");
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const config = nodePath.join(home, "config.toml");
    if (reads.kind(config) === "absent") {
      try { fs.writeFileSync(config, managedCodexConfig(reads.read(nodePath.join(personalHome, "config.toml")), personalHome), { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const kind = reads.kind(auth);
    if (kind === "link") return { ok: true, signIn: reads.kind(marker) === "file" ? "linked" : "other_link" };
    if (kind !== "absent") return { ok: true, signIn: "own" };
    fs.writeFileSync(marker, `${target}\n`, { mode: 0o600 });
    try { fs.symlinkSync(target, auth); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    return { ok: true, signIn: "linked" };
  } catch (error) {
    return { ok: false, why: `OpenRig couldn't prepare its own Codex home at ${home} (${(error as Error).message.split("\n")[0]})` };
  }
}

/** Whether `auth` is the managed home's own link to the person's sign-in, as its marker records it. */
export function isOpenRigAuthLink(auth: string): boolean {
  try {
    if (!fs.lstatSync(auth).isSymbolicLink()) return false;
    const recorded = fs.readFileSync(nodePath.join(nodePath.dirname(auth), MANAGED_AUTH_LINK_MARKER), "utf8").trim();
    return recorded.length > 0 && fs.readlinkSync(auth) === recorded;
  } catch { return false; }
}

/** A Codex member as it's created: what decides whether it gets the managed home. */
export interface CodexSeatHomeInput {
  runtime: string | null | undefined;
  /** The member's own `env:`. */
  env?: SeatEnv;
  /** The rig's stored `env:`. */
  rigEnv?: SeatEnv | null;
  codexConfigProfile?: string | null;
  accountHome?: string | null;
  /** A member that starts from an existing native conversation (fork, agent image) keeps the home that holds it. */
  sessionSource?: { mode?: string } | null;
}

/** The member's env to store (with CODEX_HOME when it gets the managed home), and, when it keeps the person's home for a
 *  reason the person should hear, which home and why. */
export interface CodexSeatHomeChoice {
  env?: SeatEnv;
  shared?: { home: string; why: string };
}

export type CodexSeatHomeChooser = (input: CodexSeatHomeInput) => CodexSeatHomeChoice;

/**
 * The choice for a new Codex member OpenRig will start itself. It gets the managed home only when nothing explicit picks
 * one (the daemon's CODEX_HOME, the member's or rig's env:, an account home), it doesn't select a Codex profile or start
 * from an existing conversation, and the person's sign-in can be shared; then the home is prepared before it's recorded.
 * Every other member is stored exactly as declared.
 */
export function codexSeatHomeChooser(opts: { openrigHome: string; daemonCodexHome: string | undefined; userHome: string;
  systemDir?: string; reads?: CodexHomeReads }): CodexSeatHomeChooser {
  const personal = nodePath.join(opts.userHome, ".codex");
  return (input) => {
    const kept = { ...(input.env ? { env: input.env } : {}) };
    if (input.runtime !== "codex" || opts.daemonCodexHome) return kept;
    if (input.env?.["CODEX_HOME"] !== undefined || input.rigEnv?.["CODEX_HOME"] !== undefined || input.accountHome) return kept;
    const profile = input.codexConfigProfile?.trim();
    if (profile) return { ...kept, shared: { home: personal, why: `it selects the Codex profile ${JSON.stringify(profile)} (codex_config_profile), whose settings are in that home` } };
    if (input.sessionSource?.mode === "fork" || input.sessionSource?.mode === "agent_image") {
      return { ...kept, shared: { home: personal, why: "it starts from an existing Codex conversation, which is kept in that home" } };
    }
    const sharing = codexSignInSharing(personal, opts.reads, opts.systemDir);
    if (!sharing.share) return { ...kept, shared: { home: personal, why: sharing.why } };
    const home = managedCodexHomePath(opts.openrigHome);
    const prepared = prepareManagedCodexHome(home, personal, opts.reads);
    if (!prepared.ok) return { ...kept, shared: { home: personal, why: prepared.why } };
    return { env: { ...(input.env ?? {}), CODEX_HOME: home } };
  };
}

/** What a first start reads and writes of a seat: its own stored env, and its rig's (RigRepository's). */
export interface CodexSeatEnvStore {
  readNodeEnv(nodeId: string): SeatEnv | "unreadable" | undefined;
  setNodeEnv(nodeId: string, env: SeatEnv | null): boolean;
  getRigEnv(rigId: string): SeatEnv | null;
}

/**
 * A never-occupied Codex seat's first start is a new conversation OpenRig starts itself, so its Codex home is chosen then,
 * as at creation, unless the seat's own env already names one: a home it gets is written to that env just before the
 * launch, which reads it. Returns the notice for a seat that keeps the person's home. The caller has made sure the seat
 * never had a session (seatNeverOccupied): an adopted seat, or one with a saved conversation, keeps the home it had.
 */
export function chooseFirstStartCodexHome(choose: CodexSeatHomeChooser, seats: CodexSeatEnvStore, rigId: string,
  node: { id: string; logicalId: string; codexConfigProfile?: string | null; accountHome?: string | null; sessionSource?: { mode?: string } | null }): string[] {
  const stored = seats.readNodeEnv(node.id);
  if (!stored || stored === "unreadable" || stored["CODEX_HOME"] !== undefined) return [];
  const choice = choose({ runtime: "codex", env: stored, rigEnv: seats.getRigEnv(rigId), codexConfigProfile: node.codexConfigProfile ?? null,
    accountHome: node.accountHome ?? null, sessionSource: node.sessionSource ?? null });
  if (choice.env?.["CODEX_HOME"] !== undefined) seats.setNodeEnv(node.id, choice.env);
  return choice.shared ? codexSharedHomeNotices([{ seat: node.logicalId, ...choice.shared }]) : [];
}

/** The person's lines for the seats that keep their own Codex home: one per home and reason, naming the seats. */
export function codexSharedHomeNotices(seats: ReadonlyArray<{ seat: string; home: string; why: string }>): string[] {
  const groups = new Map<string, { home: string; why: string; seats: string[] }>();
  for (const entry of seats) {
    const key = JSON.stringify([entry.home, entry.why]);
    const group = groups.get(key) ?? { home: entry.home, why: entry.why, seats: [] };
    group.seats.push(entry.seat);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ home, why, seats }) => {
    const one = seats.length === 1;
    return `Codex seat${one ? "" : "s"} ${seats.join(", ")} ${one ? "uses" : "use"} the Codex home ${home}, the one your own Codex sessions use, `
      + `so OpenRig's hooks, team plugin and MCP servers there also reach your own Codex sessions: ${why}. `
      + "To give a seat a Codex home of its own, sign one in (rig auth login <name> --codex-home <dir>, then rig auth switch <name> --codex-home <dir>) "
      + "and set CODEX_HOME to it in the member's env:.";
  });
}
