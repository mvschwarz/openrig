import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import type { BearerChecks } from "./middleware/auth-bearer-token.js";

/** daemon.json, as `rig daemon start` writes it for a child it verified ready (the CLI's DaemonState). `rig status`,
 *  `rig daemon stop`, crash-cart and the database-conflict check read it. A daemon a supervisor runs as the entry
 *  publishes the same record for itself (#4101). */
export interface DaemonStateRecord {
  pid: number;
  port: number;
  host: string;
  db: string;
  startedAt: string;
  pidNamespace?: string;
  /** What each bearer check had when the daemon started, never a token (#4181). Absent on records older versions wrote. */
  bearerChecks?: BearerChecks;
}

/** Whether something already listens on host:port: a bind closed at once, as `rig daemon start` checks before it
 *  spawns a daemon. Only EADDRINUSE counts; any other bind error is left to the daemon's own listener. */
export function listenerPortHeld(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
    try {
      server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(false)));
    } catch { resolve(false); }
  });
}

export interface EntryListenEndpoint { host: string; port: number; guest: boolean }

/** Every endpoint the daemon entry listens on, for its check before it opens its database: each bind host at the daemon
 *  port (the default Tailscale listener too), and the guest activity listener when one is configured. Port 0 binds an
 *  ephemeral port per listener, which nothing else can hold, so it has no daemon-port endpoint to check. */
export function entryListenEndpoints(bindHosts: readonly string[], port: number, guest?: { host: string; port: number }): EntryListenEndpoint[] {
  return [
    ...(port === 0 ? [] : bindHosts.map((host) => ({ host, port, guest: false }))),
    ...(guest ? [{ host: guest.host, port: guest.port, guest: true }] : []),
  ];
}

/** Counts the daemon's listeners as each comes up, and once all are up calls `onAllUp` with the PRIMARY listener's
 *  bound port. daemon.json names the primary host, and with port 0 each listener has an ephemeral port of its own, so
 *  the record must carry the primary's port, not whichever listener came up last. */
export function listenerTally(hosts: readonly string[], onAllUp: (primaryPort: number) => void): (host: string, boundPort: number) => void {
  let up = 0;
  let primaryPort: number | undefined;
  return (host, boundPort) => {
    if (host === hosts[0]) primaryPort = boundPort;
    if (++up === hosts.length) onAllUp(primaryPort ?? boundPort);
  };
}

/** This process's pid namespace on Linux, recorded as the CLI records the launching shell's; none elsewhere. */
export function ownPidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return undefined; }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Publishes `record` as `<home>/daemon.json` (a temporary file, then a rename). It replaces a record left by a
 *  process that is gone, or one naming this daemon's own host and port in the same pid namespace, which this daemon now holds.
 *  It keeps a record naming another running process at a different endpoint, and says so. */
export function publishDaemonState(home: string, record: DaemonStateRecord): { published: true; replacedPid?: number } | { published: false; reason: string } {
  const file = path.join(home, "daemon.json");
  let existing: Partial<DaemonStateRecord> | undefined;
  try { existing = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DaemonStateRecord>; } catch { /* none, or unreadable */ }
  const sameNamespace = (existing?.pidNamespace ?? record.pidNamespace) === record.pidNamespace;
  const other = existing && Number.isSafeInteger(existing.pid) && existing.pid! > 0
    && (existing.pid !== record.pid || !sameNamespace) ? existing.pid! : undefined;
  // A record with no host names the CLI's default, 127.0.0.1, as every reader of daemon.json takes it.
  const ownsEndpoint = sameNamespace && (existing?.host ?? "127.0.0.1") === record.host && existing?.port === record.port;
  if (other !== undefined && !ownsEndpoint) {
    if (!sameNamespace || running(other)) {
      return { published: false, reason: `it names pid ${other} on port ${existing!.port}, another process still running` };
    }
  }
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record, null, 2));
  fs.renameSync(temp, file);
  return other === undefined ? { published: true } : { published: true, replacedPid: other };
}

/** At the entry's exit: removes `<home>/daemon.json` only after a clean exit (code 0, the shutdown's clean receipt), and
 *  only while it still holds exactly the bytes this daemon published. After a failed or timed-out shutdown the record
 *  stays, as `rig daemon stop` keeps a target's state until a matching clean receipt, so `rig status` still reads it. */
export function removeOwnDaemonState(home: string, published: string, exitCode: number): "removed" | "kept" | "absent" {
  if (exitCode !== 0) return "kept";
  const file = path.join(home, "daemon.json");
  try {
    if (fs.readFileSync(file, "utf8") !== published) return "kept";
    fs.unlinkSync(file);
    return "removed";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}
