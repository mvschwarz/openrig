import type Database from "better-sqlite3";
import { seatRuntimeHome } from "./seat-runtime-home.js";

/** One Codex home the daemon's boot steps run in. `home` undefined is the daemon's own (its CODEX_HOME, else ~/.codex);
 *  `corePlugin` says a Codex seat there selected openrig-core. */
export interface CodexBootHome { home: string | undefined; seats: string[]; corePlugin: boolean }

/**
 * The distinct Codex homes this daemon's Codex seats use, each once, the daemon's own first: boot writes OpenRig's managed
 * config (and installs the team plugin) in each of them, and nowhere else. A person's own Codex home is written at boot
 * only while a seat uses it. A seat whose stored account home can't be read is left out here; its launch reports it.
 */
export function codexBootHomes(db: Database.Database, selectsCorePlugin: (nodeId: string) => boolean): CodexBootHome[] {
  const nodes = db.prepare("SELECT id FROM nodes WHERE runtime = 'codex' ORDER BY id").all() as Array<{ id: string }>;
  const byHome = new Map<string, CodexBootHome>();
  for (const { id } of nodes) {
    let home: string | undefined;
    try { home = seatRuntimeHome(db, id, "codex").home; }
    catch { continue; }
    const key = home ?? "";
    const entry = byHome.get(key) ?? { home, seats: [], corePlugin: false };
    entry.seats.push(id);
    if (!entry.corePlugin && selectsCorePlugin(id)) entry.corePlugin = true;
    byHome.set(key, entry);
  }
  return [...byHome.values()].sort((a, b) => a.home === undefined ? -1 : b.home === undefined ? 1 : a.home.localeCompare(b.home));
}
