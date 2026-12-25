/** Typed non-queue gates take precedence over custom queue IDs. */
export const TYPED_GATE_BLOCKER_PREFIXES = ["fold:", "auth:", "external:", "host:"] as const;

export function typedGateBlockerPrefix(value: string): string | null {
  const prefix = TYPED_GATE_BLOCKER_PREFIXES.find((candidate) => value.startsWith(candidate)) ?? null;
  // A `host:` value that isn't `host:<host>/<id>` stays a legacy gate name, as it was before `host:` references.
  return prefix === "host:" && parseHostBlockerRef(value) === null ? null : prefix;
}

export function isTypedGateBlocker(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const prefix = typedGateBlockerPrefix(value);
  return prefix != null && value.slice(prefix.length).trim().length > 0;
}

/** A blocker that is an item another registered host keeps: `host:<hostId>/<full qitem id>`. Neither part may be empty or
 *  carry a slash, a space or an `@` (an `@` reads as a session address). Null for any other value. */
export function parseHostBlockerRef(value: unknown): { hostId: string; qitemId: string } | null {
  if (typeof value !== "string") return null;
  const match = /^host:([^/\s@]+)\/([^/\s@]+)$/.exec(value);
  return match ? { hostId: match[1]!, qitemId: match[2]! } : null;
}

export function hostBlockerRef(hostId: string, qitemId: string): string {
  return `host:${hostId}/${qitemId}`;
}

/** Added to the no-local-item advice for a `host:` gate name that isn't `host:<host>/<id>`; empty for any other value. */
export function hostBlockerFormHint(value: string): string {
  return value.startsWith("host:") && parseHostBlockerRef(value) === null
    ? ` ${value} is not a reference to another host's item: that names the registered host and the item's full id, host:<host>/<qitem-id>.`
    : "";
}
