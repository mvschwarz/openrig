// NEGATIVE CONTROL for routing-dependencies-dist-worker.test.ts (review R4-1): the compiled worker's read, with its
// child-side size check removed. It answers whatever it read, however large, as the worker did before the check existed.
// The test uses it to show that its assertion on the emitted message fails without the check. Never used by the daemon.
import Database from "better-sqlite3";
import { setSelfHostId } from "../../dist/domain/hosts/fanout-contract.js";
import { readRoutingRequest } from "../../dist/domain/routing-dependencies.js";

process.once("message", (request) => {
  setSelfHostId(request.selfHostId);
  const db = new Database(request.filename, { readonly: true, fileMustExist: true, timeout: 0 });
  let outcome;
  try {
    outcome = db.transaction(() => readRoutingRequest(db, request.rigId !== undefined ? { rigId: request.rigId } : {}))();
  } finally {
    db.close();
  }
  process.send(outcome, () => process.disconnect());
});
