// The detached connector `rig exec run` starts, over the test's file queue instead of the daemon.
// EXEC_TEST_HOOK puts a concurrent reconciler at one point in the connector's life, holding the copy of the run it read
// earlier and settling it as interrupted: after-guard (before the connector claims its start), after-start (after it
// has, still holding the requested copy), before-end (holding the started copy, before the connector records its end).
// EXEC_TEST_RECORD_RENAME=<skip>:<refuse> lets the connector's first <skip> replaces of its run file through and refuses
// the next <refuse> with EPERM, as Windows does while another process has the file open. It replaces node:fs's
// renameSync, so it reaches whatever code writes the run file. EXEC_TEST_RECORD_PLATFORM is the platform that replace
// assumes, so the Windows branch runs on any host.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { readRun, runExecConnector, settleRun, type ConnectorHooks, type ExecRun } from "../../src/commands/exec.js";
import { CONNECTOR_MARKER, findRunProcesses } from "../../src/acp/run-processes.js";
import { fileQueue } from "./exec-file-queue.js";

const runId = process.argv[2]!;
const refusals = process.env.EXEC_TEST_RECORD_RENAME;
if (refusals) {
  const [skip, refuse] = refusals.split(":").map(Number) as [number, number];
  const fs = createRequire(import.meta.url)("node:fs") as { renameSync: (from: string, to: string) => void };
  const rename = fs.renameSync;
  let replaces = 0;
  fs.renameSync = (from, to) => {
    if (/[\\/]exec-\d{14}-[a-f0-9]{8}\.json$/.test(to)) {
      const replace = replaces++;
      if (replace >= skip && replace < skip + refuse) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM", syscall: "rename" });
      }
    }
    rename(from, to);
  };
  syncBuiltinESMExports();
}
const platform = process.env.EXEC_TEST_RECORD_PLATFORM as NodeJS.Platform | undefined;
const queue = fileQueue(process.env.EXEC_QUEUE_FILE!);
const requested = readRun(runId);
const interrupt = async (label: string, stale: ExecRun | undefined) => {
  const settled = await settleRun(stale!, { state: "interrupted", outcome: "unknown", summary: `interrupted by a test reconciler ${label}`, endedAt: new Date().toISOString() },
    `test reconciler ${label} settled ${runId}`, async () => queue);
  console.error(`reconciler ${label}: ${settled.won ? "won" : "lost"}`);
};
const hook = process.env.EXEC_TEST_HOOK;
const hooks: ConnectorHooks = hook === "after-guard" ? { afterGuard: () => interrupt(hook, requested) }
  : hook === "after-start" ? { afterStart: () => interrupt(hook, requested) }
    : hook === "before-end" ? { beforeEnd: () => interrupt(hook, readRun(runId)) }
      : hook === "scan-before-start" ? { afterGuard: async () => {
        const found = await findRunProcesses(runId, CONNECTOR_MARKER);
        if (!found.some(({ pid }) => pid === process.pid)) throw new Error("starting connector is missing from process discovery");
      } } : {};

process.exitCode = await runExecConnector(runId, queue, platform ? { ...hooks, replace: { platform } } : hooks);
