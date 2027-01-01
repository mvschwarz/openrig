import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type Database from "better-sqlite3";
import { ConfigStore } from "./config-store.js";
import { getOpenRigHome } from "./openrig-compat.js";
import { selectedRecordUnusable } from "./selected-endpoint.js";

/** An explicit configured DB wins; otherwise retain the last launch's --db selection. Either is returned as written,
 *  never normalized, so a symlink followed by ".." names the file the OS opens. Another home's choice is read the same
 *  way, with that home, its own configured path and its launch record's --db passed in (resolveHomeDb). */
export function resolveLocalDbOverride(home = getOpenRigHome(), configuredIn?: { source: string; value: unknown },
  launchDb: () => string | undefined = () => launchRecordDb(home) ?? undefined): string | undefined {
  const configured = configuredIn ?? new ConfigStore().resolveWithSource("db.path");
  if (configured.source !== "default" && typeof configured.value === "string") return configured.value;
  // #5755: a selected home's daemon.json that is there but can't be used is never read again (it may be a FIFO).
  if (home === getOpenRigHome() && selectedRecordUnusable()) return undefined;
  // No launch record, or one that can't be read: this home uses its default, never searching other homes.
  return launchDb();
}

/** The --db a home's last launch recorded in its daemon.json, as written: undefined when there's no daemon.json or it
 *  records none, and null when which one it records can't be told (the file is there but can't be read or parsed, or
 *  its db isn't a file name). */
function launchRecordDb(home: string): string | undefined | null {
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
  }
  const db = typeof state === "object" && state !== null ? (state as { db?: unknown }).db : null;
  if (db === undefined) return undefined;
  return typeof db === "string" && db.length > 0 ? db : null;
}

/** Another home's database, chosen as that home chooses its own (resolveLocalDbOverride): its config.json's db.path
 *  (that file, not this shell's environment), else its daemon.json's --db, else its default. Undefined when it can't be
 *  told from here: a path that isn't absolute (a relative one, which its daemon opened from whatever folder it started in,
 *  or an in-memory one), a config.json that can't be read, a daemon.json that's there but can't be read or parsed (it
 *  may name a database elsewhere), one whose --db differs from the db.path (a start by hand with --db, or db.path edited
 *  since that launch: either may be the file its daemon opened), or either file not shown to be a plain file or missing
 *  (plainFileAt: a FIFO would block the read, and a link into a folder that can't be searched hides what it holds). */
export function resolveHomeDb(home: string): string | undefined {
  if (plainFileAt(join(home, "daemon.json")) === null || plainFileAt(join(home, "config.json")) === null) return undefined;
  let value: unknown;
  try {
    value = new ConfigStore(join(home, "config.json")).resolveFileValue("db.path");
  } catch {
    return undefined;
  }
  const recorded = launchRecordDb(home);
  const configured = { source: typeof value === "string" && value.length > 0 ? "file" : "default", value };
  if (recorded === null || (configured.source === "file" && recorded !== undefined && recorded !== value)) return undefined;
  const selected = resolveLocalDbOverride(home, configured, () => recorded) ?? join(home, "openrig.sqlite");
  return isAbsolute(selected) ? selected : undefined;
}

/** Whether a plain file is at `file`, by stat (which follows a link): true when it is, false when nothing is there (no
 *  such file, or a file where a folder would be), and null when that can't be told: something there that isn't a plain
 *  file, or a path that can't be looked at (a folder on the way can't be searched). existsSync can't tell these apart:
 *  it's false for any failure. */
export function plainFileAt(file: string): boolean | null {
  try {
    return statSync(file).isFile() ? true : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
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
