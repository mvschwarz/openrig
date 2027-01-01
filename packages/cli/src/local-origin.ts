import { statSync } from "node:fs";
import type Database from "better-sqlite3";
import { validateHostRegistry } from "./host-registry.js";
import { openDbReadonlyAt, openLocalDbReadonly } from "./local-db.js";

/** Read the boot-minted identity without requiring the local daemon or minting a replacement. */
export function readLocalOrigin(): string | undefined {
  return readOrigin(openLocalDbReadonly, undefined);
}

/** The same identity from the database at `dbPath`, another home's, read-only: undefined when there's no file there or
 *  it holds none, and null when whether it holds one can't be told: its folder can't be looked into, it isn't a plain
 *  file (a FIFO would block the open), or it can't be opened or queried. */
export function readOriginAt(dbPath: string): string | undefined | null {
  let plainFile: boolean;
  try {
    plainFile = statSync(dbPath).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
  }
  return plainFile ? readOrigin(() => openDbReadonlyAt(dbPath), null) : null;
}

/** The identity `open`'s database holds (undefined for none), or `unread` when it can't be opened or queried. */
function readOrigin<Unread extends undefined | null>(open: () => Database.Database, unread: Unread): string | undefined | Unread {
  let db: Database.Database | undefined;
  try {
    db = open();
    const row = db.prepare("SELECT host_id FROM self_host_identity WHERE singleton = 1").get() as { host_id?: unknown } | undefined;
    const id = row?.host_id;
    if (typeof id !== "string" || id === "localhost") return undefined;
    const valid = validateHostRegistry({ hosts: [{ id, transport: "ssh", target: "identity-validation" }] }, "<local-origin>");
    return valid.ok ? id : undefined;
  } catch {
    return unread;
  } finally {
    db?.close();
  }
}
