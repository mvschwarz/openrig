import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replaceWindowsPrivateTextFile } from "../domain/private-text-file.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { claudeDeniedMcpServersDigest, type ClaudeDeniedMcpNotApplied } from "../domain/claude-denied-mcp-servers.js";

export interface ClaudeSettingsSeat { openrigHome?: string | null; session: string }
export interface ClaudeDeniedMcpSizeChoice {
  saved: readonly string[];
  /** The captured deniedMcpServers value that may stand in the list's place, sent as it is. */
  previous?: { value: unknown; handwritten: boolean } | null;
  onNotApplied?: (result: ClaudeDeniedMcpNotApplied) => void;
}
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
// A transport margin, not a settings limit: large values use Claude's native file form on every platform.
const INLINE_MARGIN_BYTES = 64 * 1024;
// Claude's --settings file limit (CLI reference).
const MAX_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const ownedName = /^(private-inline-|private-)?[a-f0-9]{64}\.json$/;
const directory = (seat: ClaudeSettingsSeat) => path.join(path.resolve(seat.openrigHome ?? getOpenRigHome()), "state", "claude-settings", digest(seat.session));

/** Read only this seat's own unchanged content-addressed file. Foreign settings files remain opaque. */
export function ownClaudeSettings(value: string, seat?: ClaudeSettingsSeat): string | undefined {
  // Continuation may serialize this value back into argv. Only the original inline input can be exposed.
  return readStagedSettings(value, seat, false)?.value;
}

function privateName(source: string, settings: string): string {
  const prefix = path.isAbsolute(source) ? "private-" : "private-inline-";
  return `${prefix}${digest(source + "\0" + settings)}.json`;
}

function readStagedSettings(value: string, seat: ClaudeSettingsSeat | undefined, includePrivate: boolean): { value: string; source?: string } | undefined {
  const name = path.basename(value);
  const match = ownedName.exec(name);
  if (!seat || path.dirname(value) !== directory(seat) || !match || (match[1] === "private-" && !includePrivate)) return undefined;
  try {
    if (!fs.lstatSync(value).isFile()) return undefined;
    const bytes = readSettingsFile(value);
    // Plain and older private stages were named by contents alone.
    if (match[1] !== "private-inline-" && `${match[1] ?? ""}${digest(bytes)}.json` === name) return { value: bytes };
    if (!match[1]) return undefined;
    const source = readSettingsFile(`${value}.source`);
    if ((!path.isAbsolute(source) && !source.trimStart().startsWith("{")) || privateName(source, bytes) !== name) return undefined;
    return { value: includePrivate ? bytes : source, source };
  } catch { return undefined; }
}

function publishSettings(file: string, value: string): void {
  if (process.platform === "win32") return replaceWindowsPrivateTextFile(file, value);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, value);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* keep the original publication error */ }
    throw error;
  }
}

type SettingsEntry = { at: number; inline: boolean; value: string };
function entries(args: readonly string[]): SettingsEntry[] {
  return args.flatMap<SettingsEntry>((arg, at) => arg.startsWith("--settings=")
    ? [{ at, inline: true, value: arg.slice(11) }]
    : arg === "--settings" && args[at + 1] !== undefined ? [{ at, inline: false, value: args[at + 1]! }] : []);
}

/** Claude applies the last --settings argument, in either spelling. Shared by composition and continuation notes. */
export function lastClaudeSettingsEntry(args: readonly string[]): SettingsEntry | undefined {
  return entries(args).at(-1);
}

/** A private stage records its original settings path or inline JSON. Older private stages have no known source. */
function stageSettings(seat: ClaudeSettingsSeat, value: string, source?: string | null): string {
  const dir = directory(seat);
  const file = path.join(dir, source ? privateName(source, value) : `${source === null ? "private-" : ""}${digest(value)}.json`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (readStagedSettings(file, seat, true)?.value !== value) {
    if (source) publishSettings(`${file}.source`, source);
    publishSettings(file, value);
  } else fs.chmodSync(file, 0o600);
  return file;
}

function settingsObject(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Claude settings must be an object");
  return value as Record<string, unknown>;
}

export function readSettingsFile(file: string, { followSymlinks = false }: { followSymlinks?: boolean } = {}): string {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (followSymlinks ? 0 : fs.constants.O_NOFOLLOW);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_FILE_BYTES) throw new Error("invalid file");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error("settings file changed during read");
    return bytes.toString("utf8", 0, offset);
  } finally { fs.closeSync(fd); }
}

/** Claude uses the last --settings argument. Compose that one and keep file-backed values out of argv. */
export function composeClaudeLaunchSettings(args: string[], seat: ClaudeSettingsSeat, cwd: string, warnings: string[],
  compose: (settings: Record<string, unknown>, requirePrivateFile: () => void) => Record<string, unknown>, onComposed?: () => void,
  onFallback?: (reason: "settings_unreadable" | "private_staging_failed") => void,
  denied?: ClaudeDeniedMcpSizeChoice): string[] {
  const selected = lastClaudeSettingsEntry(args);
  const fileBacked = selected !== undefined && !selected.value.trimStart().startsWith("{");
  let raw = selected?.value ?? "{}";
  let source: string | undefined;
  let settings: Record<string, unknown>;
  const replaceSelected = (value: string) => {
    if (!selected) return [...args, "--settings", value];
    const result = [...args];
    result[selected.inline ? selected.at : selected.at + 1] = selected.inline ? `--settings=${value}` : value;
    return result;
  };
  let fallback = args;
  try {
    if (fileBacked) {
      const file = path.resolve(cwd, raw);
      if (path.dirname(file) === directory(seat)) {
        const staged = readStagedSettings(file, seat, true);
        if (!staged) throw new Error("invalid staged settings");
        source = staged.source;
        if (source) fallback = replaceSelected(source);
        raw = staged.value;
      } else source = file;
      // Keep the path the person chose: a dotfiles manager can repoint the symlink between launches.
      if (source) raw = path.isAbsolute(source) ? readSettingsFile(source, { followSymlinks: true }) : source;
    }
    settings = settingsObject(raw);
  } catch {
    warnings.push(`OpenRig kept the original --settings ${fileBacked ? "file" : "value"} because it could not read a settings object.`);
    onFallback?.("settings_unreadable");
    return fallback;
  }

  let original = JSON.stringify(settings);
  let privateOverlay = false;
  let composedSettings = compose(settings, () => { privateOverlay = true; });
  let composed = JSON.stringify(composedSettings);
  // A list read from a person's own settings file is theirs, even when it equals the saved one. Settings too large with
  // it can't be staged, and their file is then sent as it is.
  const personsFile = source !== undefined && path.isAbsolute(source);
  if (denied && !personsFile && Buffer.byteLength(composed, "utf8") > MAX_SETTINGS_FILE_BYTES) {
    const saved = denied.saved.map(serverName => ({ serverName }));
    if (JSON.stringify(composedSettings.deniedMcpServers) === JSON.stringify(saved)) {
      const bytes = Buffer.byteLength(composed, "utf8");
      const substitute = (value: Record<string, unknown>, list: unknown) => {
        const result = { ...value };
        if (list === undefined) delete result.deniedMcpServers;
        else result.deniedMcpServers = list;
        return result;
      };
      const earlier = denied.previous?.value;
      const useEarlier = earlier !== undefined && (denied.previous?.handwritten
        || Buffer.byteLength(JSON.stringify(substitute(composedSettings, earlier)), "utf8") <= MAX_SETTINGS_FILE_BYTES);
      const sent = useEarlier ? earlier : undefined;
      settings = substitute(settings, sent);
      composedSettings = substitute(composedSettings, sent);
      original = JSON.stringify(settings);
      composed = JSON.stringify(composedSettings);
      // An inline original that a private stage keeps must hold the list sent, for a later relaunch to read back.
      if (source) source = original;
      if (!fileBacked || source) {
        raw = original;
        fallback = replaceSelected(raw);
      }
      const instead = useEarlier ? denied.previous?.handwritten ? "the handwritten captured list" : "the earlier OpenRig list" : "no denied MCP server list";
      warnings.push(`The saved denied MCP server list was not applied: Claude Code's settings would have been ${bytes} UTF-8 bytes, over its 2 MiB limit. The launch sent ${instead} instead. Save a shorter list or clear it to apply it at the next launch.`);
      denied.onNotApplied?.({ bytes, digest: claudeDeniedMcpServersDigest(denied.saved) });
    }
  }
  if (composed === original) {
    onComposed?.();
    return fallback;
  }
  if (fileBacked || privateOverlay) {
    try {
      if (Buffer.byteLength(composed, "utf8") > MAX_SETTINGS_FILE_BYTES) throw new Error("settings too large");
      raw = stageSettings(seat, composed, source ?? (fileBacked ? null : raw));
    } catch {
      warnings.push(`OpenRig kept the original ${fileBacked ? "--settings file" : "launch arguments"} because the composed launch settings could not be staged privately.`);
      onFallback?.("private_staging_failed");
      return fallback;
    }
  } else raw = composed;
  onComposed?.();
  return replaceSelected(raw);
}

/** After all composition, stage exact JSON bytes before dispatch; on write failure retain inline bytes and warn.
 * Captured live arguments protect their files while the new launch is prepared. No shared settings are written. */
export function transportClaudeSettings(args: string[], seat: ClaudeSettingsSeat, warnings: string[], liveArgs: readonly string[] = []): string[] {
  const result = [...args], dir = directory(seat);
  let wrote = false;
  for (const entry of entries(args)) {
    const bytes = Buffer.byteLength(entry.value, "utf8");
    if (bytes <= INLINE_MARGIN_BYTES) continue;
    try {
      const parsed: unknown = JSON.parse(entry.value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    } catch { continue; } // a filename or invalid JSON is passed as before
    try {
      const file = stageSettings(seat, entry.value);
      result[entry.inline ? entry.at : entry.at + 1] = entry.inline ? `--settings=${file}` : file;
      wrote = true;
    } catch (error) {
      warnings.push(`Claude --settings (${bytes} UTF-8 bytes) file write failed: ${(error as Error).message}; using the unchanged inline argument.`);
    }
  }
  if (wrote || entries(result).some(entry => readStagedSettings(entry.value, seat, true) !== undefined)) {
    const keep = new Set([...entries(result), ...entries(liveArgs)].map(entry => entry.value));
    try {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (keep.has(file)) continue;
        const staged = readStagedSettings(file, seat, true);
        if (staged) {
          fs.unlinkSync(file);
          if (staged.source) fs.unlinkSync(`${file}.source`);
        }
      }
    } catch (error) { warnings.push(`Claude settings file pruning failed: ${(error as Error).message}`); }
  }
  return result;
}
