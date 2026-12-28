// OPR.0.4.4.18 — `rig file` (v0: ONE explicit verb, copy).
//
// Every transfer names its source, destination, and policy: <hostId>:<path>
// is remote (resolving the registry's ssh entries), a bare path is local,
// and NOTHING is inferred from cwd/env/session (FR-2). Existing destination
// files are OVERWRITTEN — v0 copy semantics, stated (arch R18-2); --dry-run
// is the guard rail. The security wall lives in lib/file-transfer.ts.

import { Command } from "commander";
import { buildSftpArgv } from "../lib/native-sftp-copy.js";
import {
  planFileCopy,
  buildRsyncArgv,
  runFileCopy,
  pacedKib,
  type CopyPlan,
  type PlanDeps,
} from "../lib/file-transfer.js";
import { formatCopyRate } from "../lib/copy-rate.js";

export interface FileCommandDeps extends PlanDeps {
  run?: typeof runFileCopy;
}

function operandLabel(side: CopyPlan["src"]): string {
  return side.kind === "remote" ? `${side.host!.id}:${side.path}` : side.path;
}

/** The rate a copy runs at, and where it came from, as JSON and in words. */
function rateJson(plan: CopyPlan) {
  const rate = plan.rate ?? { limit: "unlimited" as const, origin: "unset" as const };
  return { limit: formatCopyRate(rate.limit), kibPerSecond: rate.limit === "unlimited" ? null : rate.limit.kibPerSecond, origin: rate.origin,
    ...(rate.origin === "host" ? { hostId: rate.hostId } : {}), applied: plan.rateNotApplied === undefined, notApplied: plan.rateNotApplied ?? null };
}
function rateWords(plan: CopyPlan): string {
  const rate = plan.rate ?? { limit: "unlimited" as const, origin: "unset" as const };
  const from = rate.origin === "host" ? `from host ${rate.hostId}` : rate.origin === "flag" ? "from --rate-limit" : "not set";
  return `${formatCopyRate(rate.limit)} (${from})${plan.rateNotApplied ? ", not applied" : ""}`;
}

export function fileCommand(deps: FileCommandDeps = {}): Command {
  const file = new Command("file").description(
    "Copy files locally or over SSH (native SFTP on Windows, rsync on POSIX)",
  );

  file
    .command("copy <src> <dst>")
    .description(
      "Copy a file or a folder. A folder source copies the folder itself; dir/, dir/. or . copies its contents. <hostId>:<absolute-path> = remote (ssh registry entry); bare path = local. Windows drive and UNC paths are local; other local colon names need the ./ prefix. Valid shapes: local→remote, remote→local, local→local. An existing destination is OVERWRITTEN — preview with --dry-run.",
    )
    .option("--dry-run", "Print the exact planned transfer (src, dst, host, files/bytes) and move nothing")
    .option("--rate-limit <rate>", "Pace this ssh copy, such as 64KiB/s or 2MiB/s, or unlimited. Overrides the host entry's copy_rate_limit; with neither, a copy is unlimited")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Pacing (POSIX rsync over ssh): a rate comes from --rate-limit, else the remote host's
copy_rate_limit (rig host edit <id> --copy-rate-limit 64KiB/s), else none. It limits this
one copy, not all traffic to the host. A paced copy keeps what arrived of an interrupted
file in a .rig-partial folder in the folder it receives into, never over the destination:
run the same copy again to finish from it. It shows progress, and ssh keepalives fail a dead link after about a
minute; there is no overall time limit. Before a paced upload, it prints the expected
duration from the local source's size. Local copies and native Windows SFTP can't be paced:
a rate given for one isn't applied, and the copy says so before it starts and runs unpaced.

Native Windows uses OpenSSH's SFTP subsystem. To address a remote Windows drive,
use an absolute path such as windows-box:/C:/Users/me/report.txt.
End a destination with a separator to copy into a directory, creating it if missing.
Windows uploads to POSIX keep existing file modes and create new files with mode 0600.

IPv6 targets when using rsync:
  Literal IPv6 addresses need GNU rsync. macOS's bundled openrsync does
  not support IPv6 literals, even when bracketed.
  With openrsync, configure an SSH Host alias in ~/.ssh/config:
    Host ipv6-box
      HostName 2001:db8::1
  Register that alias as the SSH host's target (target: ipv6-box).
`)
    .action(async (src: string, dst: string, opts: { dryRun?: boolean; json?: boolean; rateLimit?: string }) => {
      const planned = planFileCopy(src, dst, { dryRun: opts.dryRun, rateLimit: opts.rateLimit, registryLoader: deps.registryLoader });
      if (!planned.ok) {
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, code: planned.code, error: planned.error }));
        } else {
          console.error(planned.error);
        }
        process.exitCode = 1;
        return;
      }
      const plan = planned.plan;
      const srcLabel = operandLabel(plan.src);
      const dstLabel = operandLabel(plan.dst);
      const run = deps.run ?? runFileCopy;
      const paced = pacedKib(plan) !== null;
      // A rate this copy can't apply: said before anything runs, on stderr (JSON on stdout stays one object).
      if (plan.rateNotApplied) console.error(`Rate not applied: ${plan.rateNotApplied}`);
      // Before a paced transfer, on stderr (JSON on stdout stays one object): how much, and how long at that rate, so a
      // caller can give it time. An unknown size says so.
      if (paced && !plan.dryRun) {
        const bytes = plan.expected?.bytes ?? null, seconds = plan.expected?.seconds ?? null;
        console.error(bytes === null || seconds === null
          ? `Copying at ${rateWords(plan)}: the size isn't known before the transfer${plan.src.kind === "remote" ? " (a remote source)" : ""}, so neither is its duration; progress follows.`
          : `Copying at ${rateWords(plan)}: up to ${bytes} bytes, up to about ${seconds} s at that rate (less for data the destination already has), plus connection setup; a stalled link takes longer.`);
      }
      const result = await run(plan, ...(paced && !plan.dryRun ? [{ onProgress: (line: string) => console.error(`  ${line}`) }] : []));

      if (opts.json) {
        console.log(
          JSON.stringify({
            ok: result.ok,
            dryRun: plan.dryRun,
            src: srcLabel,
            dst: dstLabel,
            failedStep: result.failedStep,
            bytesTransferred: result.bytesTransferred ?? null,
            filesTransferred: result.filesTransferred ?? null,
            exitCode: result.exitCode,
            rate: rateJson(plan),
            expected: plan.expected ?? { bytes: null, seconds: null },
            partialFolder: result.partialFolder ?? null,
            error: result.ok ? null : result.stderr.trim() || `file copy failed (${result.failedStep})`,
            hint: result.hint ?? null,
            ...(result.warnings?.length ? { warnings: result.warnings } : {}),
            transport: result.transport ?? "rsync",
            rsyncArgv: result.transport && result.transport !== "rsync" ? null : buildRsyncArgv(plan),
            ...(result.transport === "sftp" ? { sshArgv: buildSftpArgv(plan) } : {}),
          }),
        );
        if (!result.ok) process.exitCode = 1;
        return;
      }

      for (const warning of result.warnings ?? []) console.error(`Warning: ${warning}`);
      if (result.ok) {
        if (plan.dryRun) {
          console.log(`DRY RUN — nothing moved. Planned transfer:`);
          console.log(`  ${srcLabel} → ${dstLabel}`);
          console.log(`  rate: ${rateWords(plan)}${plan.expected?.seconds != null ? `, up to about ${plan.expected.seconds} s for the source's ${plan.expected.bytes} bytes` : ""}`);
          if (result.filesTransferred !== undefined) console.log(`  files: ${result.filesTransferred}${result.bytesTransferred !== undefined ? `, bytes: ${result.bytesTransferred}` : ""}`);
          const itemized = result.stdout.split("\n").filter((l) => /^[<>ch.*][fdLDS]/.test(l));
          for (const line of itemized) console.log(`  ${line}`);
        } else {
          console.log(`Copied ${srcLabel} → ${dstLabel}${result.bytesTransferred !== undefined ? ` (${result.bytesTransferred} bytes)` : ""}`);
        }
        return;
      }
      console.error(`file copy failed [${result.failedStep}]: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
      if (result.hint) console.error(`Hint: ${result.hint}`);
      process.exitCode = 1;
    });

  return file;
}
