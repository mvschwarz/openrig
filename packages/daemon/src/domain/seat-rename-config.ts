import { configPathFor, loadConfig, type SlackConnectorConfig } from "./gateway/slack/config.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { KERNEL_OPERATOR_SESSION } from "./default-receiver.js";
import { STREAM_INTAKE_KERNEL_SEAT } from "./stream-intake.js";

// Audited against both native key registries and their consumers: only these host settings select a seat or seat list.
const HOST_SEAT_SETTINGS = ["agents.operator_session", "agents.advisor_session", "workspace.operator_seat_name",
  "acp.to", "stream.intake", "policies.idle_gate_qitem.opt_in_sessions"] as const;

/** Names in authored configuration are not aliases. List every explicit reference, without reading credentials. */
export function slackSeatRenameReferences(cfg: SlackConnectorConfig, session: string, file: string): string[] {
  const keys: string[] = [];
  if (cfg.inboundDestination === session) keys.push("inboundDestination");
  for (const [i, entry] of (cfg.channelMap ?? []).entries()) {
    if (entry.match === session) keys.push(`channelMap[${i}].match`);
    if (entry.inbound === session) keys.push(`channelMap[${i}].inbound`);
  }
  if (cfg.botInbox?.destination === session) keys.push("botInbox.destination");
  for (const [i, address] of cfg.outboundDestinations.entries()) if (address === session) keys.push(`outboundDestinations[${i}]`);
  return keys.map(key => `${file}: ${key}`);
}

/** Native settings only. A caller must also supply the live gateway's cached configuration references. */
export function seatRenameConfigConflicts(session: string, opts: {
  home?: string;
  settings?: SettingsStore;
  liveSlack?: (session: string) => string[];
} = {}): string[] {
  const settings = opts.settings ?? new SettingsStore();
  const setting = settings.resolveOne("agents.operator_session");
  const slack = slackSeatRenameReferences(loadConfig(opts.home, { strict: true }), session, configPathFor(opts.home));
  const conflicts: string[] = [];
  for (const key of HOST_SEAT_SETTINGS) {
    const resolved = settings.resolveOne(key);
    const list = key === "policies.idle_gate_qitem.opt_in_sessions";
    const streamDefaultSeat = `${STREAM_INTAKE_KERNEL_SEAT.logicalId.replace(".", "-")}@${STREAM_INTAKE_KERNEL_SEAT.rig}`;
    const matches = (value: unknown) => typeof value === "string" && (list
      ? value.split(",").map(s => s.trim()).includes(session)
      : value.trim() === session || (key === "stream.intake" && value.trim() === STREAM_INTAKE_KERNEL_SEAT.logicalId && session === streamDefaultSeat));
    const removal = key === "stream.intake" ? `rig config set ${key} <another-seat> (or off) before renaming`
      : matches(resolved.defaultValue) ? `rig config set ${key} <another-seat> before renaming`
        : `rig config reset ${key}`;
    const envRemoval = list ? "remove this seat from the environment override in the daemon launch"
      : "remove this environment override from the daemon launch";
    for (const explicit of settings.explicitValues(key)) {
      if (matches(explicit.value)) conflicts.push(explicit.source === "env"
        ? `${explicit.location}: ${envRemoval}`
        : list ? `${explicit.location} (${key}): remove ${session} from the comma-separated list`
          : `${key}: ${removal}`);
    }
    if (resolved.source === "default" && matches(resolved.value)) conflicts.push(`${key}: ${removal}`);
  }
  if (session === KERNEL_OPERATOR_SESSION && !String(setting.value ?? "").trim()) conflicts.unshift(
    "built-in kernel receiving agent: rig config set agents.operator_session <another-seat> before renaming");
  return [...new Set([...conflicts, ...slack, ...(opts.liveSlack?.(session) ?? [])])];
}

export function assertSeatRenameConfigClear(session: string, conflicts: readonly string[]): void {
  if (conflicts.length) throw new Error(`Cannot rename ${session}; these configured or built-in routes name it:\n${conflicts.map(c => `- ${c}`).join("\n")}\n` +
    "Remove these references with the named command or file/key, then restart the connector or daemon to discard cached routes. " +
    "Preview again. After starting the renamed seat, set the bindings again with its new name. Nothing renamed.");
}
