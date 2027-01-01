import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type Database from "better-sqlite3";
import { ConfigStore } from "./config-store.js";
import { getOpenRigHome } from "./openrig-compat.js";

/** An explicit configured DB wins; otherwise retain the last launch's --db selection. */
export function resolveLocalDbOverride(): string | undefined {
  const configured = new ConfigStore().resolveWithSource("db.path");
  return selectedDbOverride(getOpenRigHome(), configured.source !== "default" && typeof configured.value === "string" ? configured.value : undefined);
}

/** A home's database choice before its default, in the order its own reads use: an explicit configured path, else the
 *  last launch's --db from its daemon.json. Either is returned as written, never normalized, so a symlink followed by
 *  ".." names the file the OS opens. */
function selectedDbOverride(home: string, configured: string | undefined): string | undefined {
  if (configured !== undefined) return configured;
  try {
    const state = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    if (typeof state?.db === "string" && state.db.length > 0) return state.db;
  } catch { /* No launch record: use this home's default, never search other homes. */ }
  return undefined;
}

/** Another home's database, chosen as that home chooses its own: its config.json's db.path (that file, not this shell's
 *  environment), else its daemon.json's --db, else its default. Undefined when it can't be told from here: a path that
 *  isn't absolute (a relative one, which its daemon opened from whatever folder it started in, or an in-memory one), or
 *  a config.json that can't be read. */
export function resolveHomeDb(home: string): string | undefined {
  let configured: string | undefined;
  try {
    const value = new ConfigStore(join(home, "config.json")).resolveFileValue("db.path");
    if (typeof value === "string" && value.length > 0) configured = value;
  } catch {
    return undefined;
  }
  const selected = selectedDbOverride(home, configured) ?? join(home, "openrig.sqlite");
  return isAbsolute(selected) ? selected : undefined;
}

/** This home's database, opened read-only without requiring the local daemon. better-sqlite3 loads only when this is
 *  called, so importing this module costs a command nothing. Throws when there's no database. */
export function openLocalDbReadonly(): Database.Database {
  return openDbReadonlyAt(resolveLocalDbOverride() ?? join(getOpenRigHome(), "openrig.sqlite"));
}

/** The database at `dbPath`, opened the same way: read-only, never created. Throws when there's none. */
export function openDbReadonlyAt(dbPath: string): Database.Database {
  const Sqlite = createRequire(import.meta.url)("better-sqlite3") as typeof Database;
  return new Sqlite(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
}
