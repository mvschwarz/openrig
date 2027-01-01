import fs from "node:fs";
import { sessionRigOf } from "./session-name.js";

/**
 * A hold the machine itself asks for, when it is running out of room: while the file named by
 * OPENRIG_HOST_HOLD_FILE exists, new agents don't start and no new work is delivered to agents, so nothing new fills
 * the last of the disk. The kernel (the Advisor and the Operator) keeps starting and receiving work, a person's own
 * messages still go through, and agents already running keep going; nothing is stopped or deleted.
 *
 * Whatever manages the machine writes the file (ideally owned by another user, so an agent can't remove it) and removes
 * it once there is room again. Its content is optional JSON: { "reason": "disk", "message": "…" }; the message is
 * what a refused launch says. Unset, the hold never applies. An unreadable file (other than a missing one) or one that
 * can't be parsed still holds: it exists, so the machine asked.
 */
export interface HostHold {
  reason: string;
  message: string;
  since: string | null;
}

export const HOST_HOLD_FILE_ENV = "OPENRIG_HOST_HOLD_FILE";
const DEFAULT_MESSAGE = "This machine is nearly out of room, so new agents and new work wait until there is room again. "
  + "The Advisor and Needs you still work.";
const READ_EVERY_MS = 10_000;

export class HostHoldFile {
  private cached: { at: number; hold: HostHold | null } | null = null;
  constructor(readonly path: string | null, private readonly now: () => number = () => Date.now(),
    private readonly readEveryMs = READ_EVERY_MS) {}

  /** The hold in force, or null. Read at most once every ten seconds. */
  current(): HostHold | null {
    if (!this.path) return null;
    const at = this.now();
    if (this.cached && at - this.cached.at < this.readEveryMs) return this.cached.hold;
    const hold = readHold(this.path);
    this.cached = { at, hold };
    return hold;
  }

  /** Whether automatic delivery to this session waits. The kernel's seats, and addresses that aren't a rig's seat
   *  (people), are never held. */
  holdsSession(session: string): boolean {
    const rig = sessionRigOf(session);
    return !!rig && rig !== "kernel" && this.current() !== null;
  }
}

function readHold(path: string): HostHold | null {
  let text: string;
  let since: string | null = null;
  try {
    since = fs.statSync(path).mtime.toISOString();
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { reason: "host", message: DEFAULT_MESSAGE, since };
  }
  let reason = "host";
  let message = DEFAULT_MESSAGE;
  try {
    const parsed = JSON.parse(text) as { reason?: unknown; message?: unknown };
    if (typeof parsed?.reason === "string" && parsed.reason.trim()) reason = parsed.reason.trim().slice(0, 40);
    if (typeof parsed?.message === "string" && parsed.message.trim()) message = parsed.message.trim().slice(0, 500);
  } catch { /* an empty or partial file still holds, with the default words */ }
  return { reason, message, since };
}

export function hostHoldFromEnv(env: NodeJS.ProcessEnv = process.env): HostHoldFile {
  const value = env[HOST_HOLD_FILE_ENV]?.trim();
  return new HostHoldFile(value ? value : null);
}
