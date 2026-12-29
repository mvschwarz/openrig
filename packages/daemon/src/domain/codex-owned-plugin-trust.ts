import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { parse } from "smol-toml";
import { CODEX_CORE_PLUGIN_KEY, type CodexConfigLayerRead } from "./codex-core-plugin-install.js";
import { findTomlTable } from "./toml-tables.js";
import { platformPluginFile } from "./windows-claude-plugin-hooks.js";

const { computeCodexHookTrust, EVENT_LABELS } = createRequire(import.meta.url)("../../assets/plugins/openrig-core/hooks/scripts/codex-hook-trust.cjs");
// Published openrig-core0.1.17: Codex0.164's native baseline and the complete shipped tree agree.
const LEGACY_CONTENT = process.platform === "win32" ? "sha256:f94b92a51872b7a5c0ba57d762a8cd68208a10f4e4ffed701220feafab626889" : "sha256:3317076e0df0d10402c17f26a17f26a21264980a6f0b551a1e21a3c0f785efca";
const LEGACY_DECLARATIONS: Record<string, string> = {
  session_start: "a746b5abb568d50725b08bf39660bbf08d15fa3d3a5961208862e7beaadba43d",
  user_prompt_submit_0: "f56dfb2a70982d6a7ae4a6c4ace58b943e16dcb08fe3bc87d3c8803477f4a5c1",
  user_prompt_submit_1: "c648714b3a02675ba4ea029b8e62dbcd77569afc317ad4f1bc3e8cbfbe7b34ee",
  stop: "bb444b151db38aff570d0ceadc2cc84b21afb021f00b15b326aef55a27d87d40",
  post_compact: "f4dd49518599c67ac23c80daef3537bb03b02e23a1e8c1da1210534766afefae",
  permission_request: "75c66b08f505a22f84def73ecf6d61e98dd1b24ed8ecdcc05306eba3013e64d4",
};
const legacyDeclarations = Object.fromEntries(Object.entries(LEGACY_DECLARATIONS).map(([event, hash]) => {
  const match = /^(user_prompt_submit)_([01])$/.exec(event);
  return [`${CODEX_CORE_PLUGIN_KEY}:hooks/codex.json:${match?.[1] ?? event}:${match?.[2] ?? 0}:0`, `sha256:${hash}`];
}));
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);

/** Codex rust-v0.164.0 plugin_fingerprint.rs. Strict comparison also includes entries Codex excludes as generated files. */
export function codexPluginContentHash(root: string, strict = false, leaveOut: ReadonlySet<string> = new Set()): string {
  return pluginContentHash(root, strict, false, leaveOut);
}

/** Expected bytes after the shipped openrig-core tree's exact platform projection.
 * Installed bytes always use codexPluginContentHash, without transformation. */
export function shippedCodexPluginContentHash(root: string, strict = false, leaveOut: ReadonlySet<string> = new Set()): string {
  return pluginContentHash(root, strict, true, leaveOut);
}

function pluginContentHash(root: string, strict: boolean, shipped: boolean, leaveOut: ReadonlySet<string>): string {
  if (!fs.lstatSync(root).isDirectory()) throw new Error("plugin root is not a directory");
  const hash = createHash("sha256").update("codex-plugin-bundle-v1");
  const length = (value: number) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); hash.update(bytes); };
  // `leaveOut`: skill ids (skills.core_leave_out) whose skills/<id> folder is hashed as absent, as the vendored copy holds it.
  const leftOut = new Set([...leaveOut].map((id) => path.join("skills", id)));
  const visit = (file: string) => {
    if (leftOut.has(path.relative(root, file))) return;
    const name = path.basename(file);
    if (file !== root && !strict && (name === "__pycache__" || name === ".venv" || name.endsWith(".pyc") || name.endsWith(".egg-info"))) return;
    const relative = Buffer.from(path.relative(root, file)); length(relative.length); hash.update(relative);
    const before = fs.lstatSync(file);
    if (before.isDirectory()) {
      hash.update("directory");
      for (const child of fs.readdirSync(file).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) visit(path.join(file, child));
    } else if (before.isFile()) {
      hash.update("file");
      const fd = fs.openSync(file, readFlags);
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) throw new Error("plugin file changed while fingerprinting");
        const relative = path.relative(root, file).replaceAll("\\", "/");
        if (shipped && process.platform === "win32" && ["hooks/claude.json", "hooks/codex.json"].includes(relative)) {
          const original = fs.readFileSync(fd);
          if (original.length !== before.size) throw new Error("plugin file changed while fingerprinting");
          const projected = Buffer.from(platformPluginFile("openrig-core", relative, original.toString("utf8")));
          length(projected.length); hash.update(projected);
          return;
        }
        length(before.size);
        const buffer = Buffer.alloc(65536); let total = 0;
        while (total <= before.size) {
          const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size + 1 - total), null);
          if (!count) break;
          total += count; hash.update(buffer.subarray(0, count));
        }
        if (total !== before.size) throw new Error("plugin file changed while fingerprinting");
      } finally { fs.closeSync(fd); }
    } else throw new Error("unsupported plugin entry type");
  };
  visit(root);
  return `sha256:${hash.digest("hex")}`;
}

/** The largest record read back. */
const OWNED_RECORD_MAX_BYTES = 65536;

export function readOwnedCodexRecord(file: string): string | undefined {
  let fd: number;
  try { fd = fs.openSync(file, readFlags); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > OWNED_RECORD_MAX_BYTES || (process.platform !== "win32" && (info.mode & 0o022) !== 0)
      || (process.getuid && info.uid !== process.getuid())) throw new Error("unreadable OpenRig record");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

export function codexLegacyPluginTrustPath(configPath: string): string {
  const hash = createHash("sha256");
  for (const part of [configPath, CODEX_CORE_PLUGIN_KEY]) {
    const bytes = Buffer.from(part), size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(bytes.length)); hash.update(size); hash.update(bytes);
  }
  return path.join(path.dirname(configPath), ".hook-trust", hash.digest("hex"));
}

/** `mirrors` (P1): the relay keys OpenRig itself set to `enabled = false` to mirror the person's activity-hook choice, each
 *  with its event. Only these does OpenRig ever undo; an older daemon reading this record ignores the field. */
// Declaration keys may be a partial first grant. Content renewal still proves all current keys against native state.
interface OwnedApproval { schema: 1; plugin: string; contentHash: string; declarations: Record<string, string>; mirrors?: Record<string, string> }
export const ownedCodexApprovalPath = (configPath: string) => path.join(path.dirname(configPath), ".openrig-core-hook-trust.json");

/**
 * No native baseline is changed. Content approval advances for approved declarations. A declaration changed by a new
 * shipped bundle is renewed only from OpenRig's own record (#17): every approval must still equal the recorded
 * declaration and content. `trustedHashes` names the declarations to rewrite; `hashes` the content approvals.
 */
export function planOwnedCodexContentApproval(input: {
  configPath: string; content: string; layers: CodexConfigLayerRead[]; shipped: string; installed: string; freshGrant?: boolean;
  /** skills.core_leave_out: the installed tree may be the shipped one without these skills' folders. */
  leaveOut?: ReadonlySet<string>;
  /** P1: relay keys OpenRig keeps off as the person's activity choice (this grant's, or the owned record's). */
  mirrors?: Record<string, string>;
}): { hashes: Record<string, string>; trustedHashes: Record<string, string>; approval: OwnedApproval } | undefined {
  try {
    const installed = codexPluginContentHash(input.installed, true);
    const omitted = installed === shippedCodexPluginContentHash(input.shipped, true) ? new Set<string>()
      : input.leaveOut?.size && installed === shippedCodexPluginContentHash(input.shipped, true, input.leaveOut) ? input.leaveOut : undefined;
    if (!omitted) return;
    // The trees just matched (less any left-out skills), so approve the expected projected source bytes rather than rereading the cache.
    const contentHash = shippedCodexPluginContentHash(input.shipped, false, omitted);
    const declarations: Record<string, string> = {};
    const manifest = JSON.parse(platformPluginFile("openrig-core", "hooks/codex.json", fs.readFileSync(path.join(input.shipped, "hooks/codex.json"), "utf8")));
    for (const [event, groups] of Object.entries(manifest.hooks) as Array<[string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>]> ) {
      groups.forEach((group, groupIndex) => group.hooks.forEach((handler, handlerIndex) => {
        const { key, hash } = computeCodexHookTrust(event, { ...handler, matcher: group.matcher, timeoutSec: handler.timeout,
          keySource: `${CODEX_CORE_PLUGIN_KEY}:hooks/codex.json`, groupIndex, handlerIndex });
        declarations[key] = hash;
      }));
    }
    if (Object.keys(declarations).length !== 6) return;
    const docs = input.layers.map(layer => {
      if (layer.state === "unreadable") throw new Error("unknown config layer");
      return { ...layer, doc: layer.state === "read" ? parse(layer.content) : {} };
    });
    const doc = parse(input.content) as any;
    const otherChoice = (value: any, key: string, checkRoot = true): boolean => value !== null && typeof value === "object"
      && ((checkRoot && Object.hasOwn(value.hooks?.state ?? {}, key)) || Object.values(value).some(child => otherChoice(child, key)));
    const nestedPluginChoice = (value: any, nested = false): boolean => value !== null && typeof value === "object"
      && ((nested && (Object.hasOwn(value.plugins ?? {}, CODEX_CORE_PLUGIN_KEY) || Object.hasOwn(value.plugins ?? {}, "_default")))
        || Object.values(value).some(child => nestedPluginChoice(child, true)));
    if (docs.some(layer => nestedPluginChoice(layer.doc))) return;
    const states = doc.hooks?.state ?? {};
    for (const [key, hash] of Object.entries(declarations)) {
      const state = states[key];
      const mirrored = !!input.mirrors?.[key] && state?.enabled === false;
      if (!state || (state.enabled !== undefined && state.enabled !== true && !mirrored) || typeof state.trusted_hash !== "string"
        || Object.keys(state).some(field => !["enabled", "trusted_hash", "trusted_content_hash"].includes(field))
        || findTomlTable(input.content.split("\n"), ["hooks", "state", key]) < 0
        || docs.some(layer => otherChoice(layer.doc, key, layer.path !== input.configPath))) return;
    }
    const mirrors = Object.fromEntries(Object.entries(input.mirrors ?? {}).filter(([key]) => states[key]?.enabled === false));
    const approval: OwnedApproval = { schema: 1, plugin: CODEX_CORE_PLUGIN_KEY, contentHash, declarations,
      ...(Object.keys(mirrors).length > 0 ? { mirrors } : {}) };
    const hashes = Object.fromEntries(Object.keys(declarations).map(key => [key, contentHash]));
    const changed = Object.entries(declarations).filter(([key, hash]) => states[key].trusted_hash !== hash);
    const parseRecord = parseOwnedCodexApproval;
    if (changed.length > 0) {
      // Only OpenRig's own saved record proves these approvals are its earlier grant; the legacy fallback below doesn't.
      const saved = readOwnedCodexRecord(ownedCodexApprovalPath(input.configPath));
      const previous = saved === undefined ? undefined : parseRecord(saved);
      if (input.freshGrant || !previous) return;
      for (const key of Object.keys(declarations)) {
        if (states[key].trusted_hash !== previous.declarations[key] || states[key].trusted_content_hash !== previous.contentHash) return;
      }
      return { hashes, trustedHashes: Object.fromEntries(changed), approval };
    }
    if (input.freshGrant) return { hashes, trustedHashes: {}, approval };
    if (Object.keys(declarations).every(key => states[key].trusted_content_hash === contentHash)) return { hashes: {}, trustedHashes: {}, approval };
    const baseline = readOwnedCodexRecord(codexLegacyPluginTrustPath(input.configPath));
    if (Object.keys(declarations).every(key => (states[key].trusted_content_hash ?? baseline) === contentHash)) return { hashes, trustedHashes: {}, approval };
    const saved = readOwnedCodexRecord(ownedCodexApprovalPath(input.configPath));
    const previous = saved === undefined ? { schema: 1 as const, plugin: CODEX_CORE_PLUGIN_KEY,
      contentHash: LEGACY_CONTENT, declarations: legacyDeclarations } : parseRecord(saved);
    if (!previous) return;
    for (const [key, hash] of Object.entries(declarations)) {
      if (previous.declarations[key] !== hash || (states[key].trusted_content_hash ?? baseline) !== previous.contentHash) return;
    }
    return { hashes, trustedHashes: {}, approval };
  } catch { return undefined; } // Unknown ownership or config leaves native review in place.
}

/** Shared owned-record I/O; undefined consumes a record after its native write succeeds. */
export function writeOwnedCodexRecord(file: string, content: string | undefined): void {
  if (readOwnedCodexRecord(file) === content) return;
  if (content === undefined) { fs.unlinkSync(file); return; }
  if (Buffer.byteLength(content) > OWNED_RECORD_MAX_BYTES) throw new Error("OpenRig's record would be too large to read back");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
}

/** OpenRig's own approval record, or undefined when it isn't a well-formed record of OpenRig's (unknown ownership). */
export function parseOwnedCodexApproval(saved: string): OwnedApproval | undefined {
  const previous: OwnedApproval = JSON.parse(saved);
  const hash = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
  const prefix = CODEX_CORE_PLUGIN_KEY + ":hooks/codex.json:";
  const declarations = previous?.declarations;
  if (previous?.schema !== 1 || previous.plugin !== CODEX_CORE_PLUGIN_KEY || !hash(previous.contentHash)
    || !declarations || typeof declarations !== "object" || Array.isArray(declarations)) return;
  const entries = Object.entries(declarations);
  if (entries.length === 0 || entries.length > 6 || !entries.every(([key, value]) => key.startsWith(prefix) && hash(value))) return;
  const mirrors = previous.mirrors;
  if (mirrors !== undefined && (!mirrors || typeof mirrors !== "object" || Array.isArray(mirrors)
    || !Object.entries(mirrors).every(([key, event]) => typeof event === "string"
      && ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"].includes(event)
      && key === prefix + EVENT_LABELS[event] + ":0:0" && declarations[key] !== undefined))) return;
  return previous;
}

/** P1: OpenRig's owned approval record for this config, or undefined (absent, unreadable or not OpenRig's). */
export function readOwnedCodexApproval(configPath: string): OwnedApproval | undefined {
  try { const saved = readOwnedCodexRecord(ownedCodexApprovalPath(configPath)); return saved === undefined ? undefined : parseOwnedCodexApproval(saved); }
  catch { return undefined; }
}

export type { OwnedApproval };

export function recordOwnedCodexApproval(configPath: string, approval: OwnedApproval): void {
  writeOwnedCodexRecord(ownedCodexApprovalPath(configPath), `${JSON.stringify(approval, null, 2)}\n`);
}
