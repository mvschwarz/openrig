import { terminalSafeText } from "../terminal-safe-text.js";
import { columnIndex, columns } from "../visual-layout.js";
import type { HostNode } from "../types.js";

// Registry aliases cannot contain a colon.
export const PULL_RECEIVER_NAVIGATION_PREFIX = "pull:";

export function hostNavigationLabel(name: string): string {
  return name.startsWith(PULL_RECEIVER_NAVIGATION_PREFIX) ? name.slice(PULL_RECEIVER_NAVIGATION_PREFIX.length) : name;
}

export function sanitizeHostDisplayName(value: string): string {
  // A configured display name is a label, so it is trimmed, keeps no bidi marks, and closes the gap a
  // removed control byte leaves: a name that never meant to contain one should read as the name it was.
  // The bidi removal is asked for here because the shared helper keeps them by default.
  return terminalSafeText(value, { trim: true, control: "remove", keepBidi: false });
}

function displayName(host: HostNode): string | undefined {
  const name = host.displayName === undefined ? undefined : sanitizeHostDisplayName(host.displayName);
  return name && name !== host.name ? name : undefined;
}

/** Display the configured name beside the identity accepted by host commands. */
export function hostLabel(host: HostNode): string {
  if (host.pullReceiver) return host.id ?? host.name;
  const name = displayName(host);
  return name ? `${name} (${host.name})` : host.name;
}

export function hostReachabilityLabel(host: HostNode): "reachable" | "unreachable" | "unknown" {
  return host.reachable === true ? "reachable" : host.reachable === false ? "unreachable" : "unknown";
}

export function hostReachabilitySuffix(host: HostNode): string {
  if (host.pullReceiver) return " (pull receiver)";
  return host.reachable === true ? "" : ` (${hostReachabilityLabel(host)})`;
}

/** Keep the command identity first, with room for the existing reachability suffix. */
export function hostExplorerLabel(host: HostNode, width: number): string {
  const suffix = hostReachabilitySuffix(host);
  if (host.pullReceiver) {
    const label = hostLabel(host);
    return columns(label + suffix) <= width ? label + suffix : `${label} (pull)`;
  }
  const name = displayName(host);
  const room = width - columns(host.name) - columns(suffix) - 3; // " · "
  if (!name || room < 1) return host.name + suffix;
  if (columns(name) <= room) return `${host.name} · ${name}${suffix}`;
  const clipped = name.slice(0, columnIndex(name, room - 1));
  return `${host.name} · ${clipped}…${suffix}`;
}
