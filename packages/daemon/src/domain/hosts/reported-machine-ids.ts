import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getOpenRigHome } from "../../openrig-compat.js";

/**
 * The id each paired machine last reported (its /healthz selfHostId, or over its link), kept in this daemon's own OPENRIG_HOME so it
 * survives a restart: a paired machine that's offline after one still joins its network directory record, and the network's entry for
 * the same computer, instead of being listed twice. Display only, for the host list's `machineId`: never a route. Queue routing reads
 * only the registry's hostId and `rig host doctor`'s learned bindings (host-bindings.json), unchanged.
 *
 * Keyed as the host list keys it (`<transport>:<entry id>`), with the address it answered at (`at`): an entry pointed at another address
 * doesn't carry the old machine's id. Fail-open: a missing, unreadable or corrupt file is empty, and a failed write keeps today's
 * in-memory behaviour.
 */
export interface ReportedMachineId { at: string; machineId: string }
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ENTRIES = 500;

export function reportedMachineIdsPath(home: string = getOpenRigHome()): string {
  return join(home, "host-reported-ids.json");
}

export function loadReportedMachineIds(path: string = reportedMachineIdsPath()): Map<string, ReportedMachineId> {
  const out = new Map<string, ReportedMachineId>();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { version?: unknown; ids?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !parsed.ids || typeof parsed.ids !== "object") return out;
    for (const [key, raw] of Object.entries(parsed.ids as Record<string, unknown>)) {
      const r = raw as { at?: unknown; machineId?: unknown } | null;
      if (out.size >= MAX_ENTRIES) break;
      if (r && typeof r.at === "string" && r.at.length <= 2048 && typeof r.machineId === "string" && ID.test(r.machineId) && key.length <= 300) {
        out.set(key, { at: r.at, machineId: r.machineId });
      }
    }
  } catch { /* fail-open: none kept */ }
  return out;
}

/** Writes the whole map (private to this user), through a temporary file, so a reader never sees half of it. False when it couldn't. */
export function saveReportedMachineIds(ids: Map<string, ReportedMachineId>, path: string = reportedMachineIdsPath()): boolean {
  try {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, ids: Object.fromEntries([...ids].slice(0, MAX_ENTRIES)) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}
