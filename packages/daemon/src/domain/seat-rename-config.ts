import { dirname, isAbsolute, join } from "node:path";
import fs from "node:fs";
import { configPathFor, loadConfig, saveConfig, validateConfig, type SlackConnectorConfig } from "./gateway/slack/config.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { KERNEL_OPERATOR_SESSION } from "./default-receiver.js";
import { STREAM_INTAKE_KERNEL_SEAT } from "./stream-intake-target.js";

// Only native fields that select a seat; never arbitrary labels, credentials or authored specs.
const HOST_SEAT_SETTINGS = ["agents.operator_session", "agents.advisor_session", "workspace.operator_seat_name",
  "acp.to", "stream.intake", "policies.idle_gate_qitem.opt_in_sessions"] as const;
type SettingKey = typeof HOST_SEAT_SETTINGS[number];
type Reference = { key: string; from: string; to: string };
export type SeatRenameConfigMove =
  | (Reference & { kind: "setting"; key: SettingKey; file: string; source: "file" | "default" })
  | (Reference & { kind: "slack"; file: string; previous?: SlackConnectorConfig })
  | (Reference & { kind: "gateway" });
export type GatewaySeatRenameMove = Extract<SeatRenameConfigMove, { kind: "gateway" }>;
export interface SeatRenameConfiguration { moves: SeatRenameConfigMove[]; blocked: string[] }

function slackSlots(cfg: SlackConnectorConfig): Array<{ key: string; value: string; set: (value: string) => void }> {
  const slots = [{ key: "inboundDestination", value: cfg.inboundDestination, set: (v: string) => { cfg.inboundDestination = v; } }];
  for (const [i, entry] of (cfg.channelMap ?? []).entries()) {
    slots.push({ key: `channelMap[${i}].match`, value: entry.match, set: v => { entry.match = v; } });
    if (entry.inbound !== undefined) slots.push({ key: `channelMap[${i}].inbound`, value: entry.inbound, set: v => { entry.inbound = v; } });
  }
  const inbox = cfg.botInbox;
  if (inbox) slots.push({ key: "botInbox.destination", value: inbox.destination, set: v => { inbox.destination = v; } });
  for (const [i, value] of cfg.outboundDestinations.entries()) slots.push({ key: `outboundDestinations[${i}]`, value, set: v => { cfg.outboundDestinations[i] = v; } });
  return slots;
}

export function previewSlackSeatRename(cfg: SlackConnectorConfig, from: string, to: string): GatewaySeatRenameMove[] {
  applySlackSeatRename(structuredClone(cfg), { from, to });
  return slackSlots(cfg).filter(slot => slot.value === from).map(({ key }) => ({ kind: "gateway", key, from, to }));
}
export function applySlackSeatRename(cfg: SlackConnectorConfig, move: Pick<Reference, "from" | "to">): boolean {
  const next = structuredClone(cfg), slots = slackSlots(next).filter(slot => slot.value === move.from);
  if (!slots.length) return false;
  for (const slot of slots) slot.set(move.to);
  validateConfig(next); // The same strict check as saveConfig, before changing a saved or running configuration.
  Object.assign(cfg, next);
  return true;
}
function carriedSetting(key: SettingKey, value: string, from: string, to: string): string {
  if (key === "policies.idle_gate_qitem.opt_in_sessions")
    return value.split(",").map(part => part.trim() === from ? part.replace(from, to) : part).join(",");
  const streamSeat = `${STREAM_INTAKE_KERNEL_SEAT.logicalId.replace(".", "-")}@${STREAM_INTAKE_KERNEL_SEAT.rig}`;
  return value.trim() === from || key === "stream.intake" && value.trim() === STREAM_INTAKE_KERNEL_SEAT.logicalId && from === streamSeat
    || key === "agents.operator_session" && from === KERNEL_OPERATOR_SESSION && !value.trim() ? to : value;
}

/** Preview is read-only, including values hidden by an environment override. Defaults become explicit native settings. */
export function previewSeatRenameConfiguration(from: string, to: string, opts: {
  home: string; settings?: SettingsStore; liveSlack?: (from: string, to: string) => GatewaySeatRenameMove[];
}): SeatRenameConfiguration {
  const settings = opts.settings ?? new SettingsStore(join(opts.home, "config.json"));
  const moves: SeatRenameConfigMove[] = [], blocked: string[] = [];
  for (const key of HOST_SEAT_SETTINGS) {
    const resolved = settings.resolveOne(key), explicit = settings.explicitValues(key);
    for (const entry of explicit) {
      const value = String(entry.value), next = carriedSetting(key, value, from, to);
      if (next === value) continue;
      if (entry.source === "env") blocked.push(`${entry.location}: change ${from} to ${to} in the daemon launch; OpenRig cannot rewrite this environment override`);
      else moves.push({ kind: "setting", key, from: value, to: next, file: settings.configPath, source: "file" });
    }
    if (resolved.source === "default") {
      const value = String(resolved.value ?? ""), next = carriedSetting(key, value, from, to);
      if (next !== value) moves.push({ kind: "setting", key, from: value, to: next, file: settings.configPath, source: "default" });
    }
  }
  const cfg = loadConfig(opts.home, { strict: true });
  try {
    moves.push(...previewSlackSeatRename(cfg, from, to).map(({ kind: _kind, ...entry }) => ({ ...entry, kind: "slack" as const,
      file: configPathFor(opts.home) })));
  } catch (error) { blocked.push(`Slack settings: ${error instanceof Error ? error.message : String(error)}`); }
  try { moves.push(...(opts.liveSlack?.(from, to) ?? [])); }
  catch (error) { blocked.push(`Running Slack gateway: ${error instanceof Error ? error.message : String(error)}`); }
  return { moves, blocked };
}

/** Capture only at commit, in the retry journal; never attach connector contents to a preview or receipt. */
export function journalSeatRenameConfigMoves<T extends { kind: string; file?: string }>(moves: T[]): T[] {
  const captured = new Set<string>();
  return moves.map(move => {
    if (move.kind !== "slack" || !move.file || captured.has(move.file)) return move;
    captured.add(move.file);
    return { ...move, previous: loadConfig(dirname(move.file), { strict: true }) };
  });
}

/** Decode the existing receipt's move list; older receipts contain only file/directory entries. */
export function readSeatRenameConfigMove(value: Record<string, unknown>): SeatRenameConfigMove {
  if (typeof value.key !== "string" || typeof value.from !== "string" || typeof value.to !== "string" || value.from === value.to)
    throw new Error("Pending seat configuration move is unreadable; nothing launched");
  const ref = { key: value.key, from: value.from, to: value.to };
  const slackKey = /^(inboundDestination|botInbox\.destination|channelMap\[\d+\]\.(match|inbound)|outboundDestinations\[\d+\])$/.test(ref.key);
  if (value.kind === "gateway" && (slackKey || ref.key === "inbound")) return { ...ref, kind: "gateway" };
  if (typeof value.file !== "string" || !isAbsolute(value.file)) throw new Error("Pending seat configuration file is unreadable; nothing launched");
  if (value.kind === "slack" && slackKey && configPathFor(dirname(value.file)) === value.file) {
    const previous = value.previous as SlackConnectorConfig | undefined;
    if (previous !== undefined) validateConfig(previous);
    return { ...ref, kind: "slack", file: value.file, ...(previous === undefined ? {} : { previous }) };
  }
  const key = HOST_SEAT_SETTINGS.find(key => key === ref.key);
  if (value.kind === "setting" && key && (value.source === "file" || value.source === "default"))
    return { ...ref, key, kind: "setting", file: value.file, source: value.source };
  throw new Error("Pending seat configuration move is unreadable; nothing launched");
}

/** While recovery reserves the old name, every remaining reference to it still belongs to this seat. Preserve other edits. */
export function applySeatRenameConfigMove(move: SeatRenameConfigMove, from: string, to: string, gateway?: (move: GatewaySeatRenameMove) => void,
  operatorBinding?: (from: string, resolved: string) => void): void {
  if (move.kind === "gateway") { gateway?.(move); return; } // No live wire: its next construction reads the carried native files.
  if (move.kind === "slack") {
    const home = dirname(move.file);
    let cfg: SlackConnectorConfig;
    try { cfg = loadConfig(home, { strict: true }); }
    catch (error) {
      // The journal commits before the native in-place save. Only malformed JSON can be its partial write;
      // unreadable files and valid later edits still use the ordinary strict/native behavior.
      if (!(error instanceof Error && error.cause instanceof SyntaxError) || !move.previous) throw error;
      cfg = structuredClone(move.previous);
    }
    if (applySlackSeatRename(cfg, { from, to })) {
      checkSlackSave(cfg, home);
      saveConfig(cfg, home);
    }
    return;
  }
  const settings = new SettingsStore(move.file), explicit = settings.explicitValues(move.key).find(entry => entry.source === "file");
  const current = String(explicit?.value ?? settings.resolveOne(move.key).defaultValue ?? ""), next = carriedSetting(move.key, current, from, to);
  if (current !== next) {
    if (next === settings.resolveOne(move.key).defaultValue) settings.reset(move.key);
    else settings.set(move.key, next);
  }
  // Retry notifies even if the file write already completed; the live binding may still need recovery.
  if (move.key === "workspace.operator_seat_name") operatorBinding?.(from, String(settings.resolveOne(move.key).value));
}

/** Catch validation/data-write failures before touching the real file, retaining native in-place save semantics. */
function checkSlackSave(cfg: SlackConnectorConfig, home: string): void {
  const target = fs.realpathSync(configPathFor(home));
  let probe: string;
  try { probe = fs.mkdtempSync(join(dirname(target), ".seat-rename-slack-")); }
  catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try { saveConfig(cfg, probe); }
  finally { fs.rmSync(probe, { recursive: true, force: true }); }
}
