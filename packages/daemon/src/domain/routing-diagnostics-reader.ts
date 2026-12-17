import Database from "better-sqlite3";
import { setSelfHostId } from "./hosts/fanout-contract.js";
import { readRoutingDiagnostics } from "./routing-diagnostics.js";
import type { RoutingDiagnosticRequest } from "./routing-diagnostics-process.js";

process.once("message", ({ filename, rigId, selfHostId }: RoutingDiagnosticRequest) => {
  setSelfHostId(selfHostId);
  const db = new Database(filename, { readonly: true, fileMustExist: true, timeout: 0 });
  let report: ReturnType<typeof readRoutingDiagnostics>;
  try {
    report = db.transaction(() => readRoutingDiagnostics(db, rigId))();
  } finally {
    db.close();
  }
  // Node may still be draining queued IPC messages during this handler.
  process.send!(report, (error) => {
    if (error) throw error;
    process.disconnect();
  });
});
