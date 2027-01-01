/** A canonical seat address an `escalates_to` edge may name instead of a seat of its own rig: another rig's seat on this
 *  daemon (`member@rig`), or a seat on another host (`member@rig@host`). Not a person or a synthetic destination. */
export function isEscalationTargetRef(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]+@[a-zA-Z0-9_-]+(@[a-zA-Z0-9_.-]+)?$/.test(value)
    && !value.startsWith("human@") && !value.split("@").slice(1).includes("external");
}

/** The host part of a host-qualified escalation target (`member@rig@host`), or null for a same-daemon address. */
export function escalationTargetHost(value: string): string | null {
  const parts = value.split("@");
  return parts.length === 3 ? parts[2]! : null;
}
