import Database from "better-sqlite3";
import { setSelfHostId } from "./hosts/fanout-contract.js";
import { readRoutingDiagnostics } from "./routing-diagnostics.js";
import type { RoutingDiagnosticRequest } from "./routing-diagnostics-process.js";

process.once("message", ({ filename, rigId, selfHostId }: RoutingDiagnosticRequest) => {
  setSelfHostId(selfHostId);
  const db = new Database(filename, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    process.send!(db.transaction(() => readRoutingDiagnostics(db, rigId))());
  } finally {
    db.close();
  }
  process.disconnect();
});
