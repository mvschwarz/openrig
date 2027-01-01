import type Database from "better-sqlite3";
import { validateHostRegistry } from "./host-registry.js";
import { openDbReadonlyAt, openLocalDbReadonly } from "./local-db.js";

/** Read the boot-minted identity without requiring the local daemon or minting a replacement. */
export function readLocalOrigin(): string | undefined {
  return readOrigin(openLocalDbReadonly);
}

/** The same identity from the database at `dbPath`, another home's: read-only, and undefined when there's none. */
export function readOriginAt(dbPath: string): string | undefined {
  return readOrigin(() => openDbReadonlyAt(dbPath));
}

function readOrigin(open: () => Database.Database): string | undefined {
  let db: Database.Database | undefined;
  try {
    db = open();
    const row = db.prepare("SELECT host_id FROM self_host_identity WHERE singleton = 1").get() as { host_id?: unknown } | undefined;
    const id = row?.host_id;
    if (typeof id !== "string" || id === "localhost") return undefined;
    const valid = validateHostRegistry({ hosts: [{ id, transport: "ssh", target: "identity-validation" }] }, "<local-origin>");
    return valid.ok ? id : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
