import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";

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
  const ownsEndpoint = sameNamespace && existing?.host === record.host && existing?.port === record.port;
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
