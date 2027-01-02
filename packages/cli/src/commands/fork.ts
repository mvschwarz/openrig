// OPR.0.4.3.05 seat-forking closeout — the top-level `rig fork` verb.
//
// One discoverable command that branches a live seat's context into a new
// seat. It is a THIN client over the shipped agent-image fork foundation: it
// POSTs to the narrow daemon fork composer (/api/agent-images/fork), which
// resolves the native resume id server-side and composes add_member. The
// native id is redacted at every wire boundary and never reaches the CLI.
//
//   default        one-shot fork, no library growth (mode: fork, native_id)
//   --keep-image   also capture a durable, PINNED (prune-protected) image

import { Command } from "commander";
import { DaemonClient, SEAT_LAUNCH_TIMEOUT_MS } from "../client.js";
import { readSelectedHost } from "../host-selection.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import { renderCaughtTransportError } from "../cli-error.js";
import { resolveRigHandle } from "../rig-handle.js";
import type { StatusDeps } from "./status.js";

interface ForkResponse {
  ok?: boolean;
  code?: string;
  error?: string;
  message?: string;
  errors?: string[];
  result?: {
    podNamespace?: string;
    node?: { logicalId: string; status: string; error?: string; sessionName?: string };
    warnings?: string[];
  };
  image?: { id: string; name: string; version: string; pinned: boolean };
  /** OPR.0.7.0.9: whether the source seat's launch additions were carried into the fork, and why not if they weren't. */
  launchAdditions?: "carried" | "partial" | "not_carried";
  launchAdditionsNote?: string;
  claudeAutoModeNote?: string;
  claudeDeniedMcpServersNote?: string;
  processLimitsNote?: string;
}

/** A fork snapshots the source seat and then launches its successor, so it waits as long as a seat launch does.
 *  A fork often takes longer than the client's 5 s default, which cut it off and reported a failure while the new seat came up. */
export const FORK_TIMEOUT_MS = SEAT_LAUNCH_TIMEOUT_MS;

export function forkCommand(depsOverride?: StatusDeps, timing: { forkTimeoutMs?: number } = {}): Command {
  const cmd = new Command("fork")
    .description("Fork a live seat's context into a new seat (composes the shipped agent-image fork path)")
    .argument("<source-session>", "Source session canonical name (e.g., dev-impl@openrig-delivery)")
    .requiredOption("--rig <rig>", "Target rig name or id")
    .requiredOption("--pod <pod-namespace>", "Target existing pod namespace")
    .requiredOption("--member <member-id>", "New member id for the forked successor")
    .option("--keep-image", "Also capture a durable, pinned agent image (default forks one-shot with no library growth)")
    .option("--image-name <name>", "Name for the kept image (with --keep-image; default fork-<member>)")
    .option("--image-version <version>", "Version for the kept image (default 1)")
    .option("--rig-root <path>", "Root directory for agent resolution")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  rig fork dev-impl@openrig-delivery --rig openrig-delivery --pod dev --member dev-impl-fork
  rig fork dev-impl@openrig-delivery --rig openrig-delivery --pod dev --member dev-impl-2 --keep-image --image-name impl-primed
`)
    .action(async (sourceSession: string, opts: {
      rig: string;
      pod: string;
      member: string;
      keepImage?: boolean;
      imageName?: string;
      imageVersion?: string;
      rigRoot?: string;
      json?: boolean;
    }) => {
      try {
        const deps = depsOverride ?? {
          lifecycleDeps: realDeps(),
          clientFactory: (url: string) => new DaemonClient(url),
        };
        const status = await getDaemonStatus(deps.lifecycleDeps);
        if (!daemonStatusGuard(status, { json: opts.json })) return;
        const client = deps.clientFactory(getDaemonUrl(status));
        const resolution = await resolveRigHandle(client, opts.rig);
        if (resolution.kind === "ambiguous") {
          const msg = `'${opts.rig}' matches ${resolution.ids.length} rigs. Refusing to fork: an ambiguous name could act on the wrong rig. Re-run with the specific id: ${resolution.ids.join(", ")}`;
          if (opts.json) console.log(JSON.stringify({ ok: false, code: "rig_ambiguous", message: msg, candidates: resolution.ids }, null, 2));
          else console.error(msg);
          process.exitCode = 1;
          return;
        }

        const body: Record<string, unknown> = {
          sourceSession,
          rigId: resolution.kind === "resolved" ? resolution.id : opts.rig,
          pod: opts.pod,
          member: opts.member,
        };
        if (opts.keepImage) body["keepImage"] = true;
        if (opts.imageName) body["imageName"] = opts.imageName;
        if (opts.imageVersion) body["imageVersion"] = opts.imageVersion;
        if (opts.rigRoot) body["rigRoot"] = opts.rigRoot;

        const res = await client.post<ForkResponse>("/api/agent-images/fork", body, { timeoutMs: timing.forkTimeoutMs ?? FORK_TIMEOUT_MS });
        const data = res.data;

        if (opts.json) {
          console.log(JSON.stringify(data, null, 2));
          if (res.status >= 400 || !data.ok || (data.result?.node && data.result.node.status !== "launched")) {
            process.exitCode = 1;
          }
          return;
        }

        if (res.status >= 400 || !data.ok) {
          const msg = data.message
            ?? (data.errors && data.errors.length > 0 ? data.errors.join("; ") : data.error)
            ?? `Fork failed (HTTP ${res.status})`;
          console.error(msg);
          process.exitCode = 1;
          return;
        }

        const node = data.result?.node;
        const icon = node?.status === "launched" ? "OK" : "FAIL";
        const session = node?.sessionName ? ` (${node.sessionName})` : "";
        const error = node?.error ? ` - ${node.error}` : "";
        console.log(`Forked ${sourceSession} into rig ${opts.rig}`);
        console.log(`  Pod: ${data.result?.podNamespace ?? opts.pod}`);
        console.log(`  New seat: [${icon}] ${node?.logicalId ?? opts.member}${session}${error}`);
        if (data.launchAdditions === "carried") console.log("  Launch additions: carried from the source seat");
        if (data.launchAdditions === "partial") console.log("  Launch additions: partly carried from the source seat");
        if (data.launchAdditionsNote) console.log(`  Warning: ${data.launchAdditionsNote}`);
        if (data.claudeAutoModeNote) console.log(`  Warning: ${data.claudeAutoModeNote}`);
        if (data.claudeDeniedMcpServersNote) console.log(`  Warning: ${data.claudeDeniedMcpServersNote}`);
        if (data.processLimitsNote) console.log(`  Warning: ${data.processLimitsNote}`);
        if (data.image) {
          console.log(`  Kept image: ${data.image.name} v${data.image.version} (pinned, protected from prune)`);
        } else {
          console.log("  One-shot fork (no image retained)");
        }
        for (const w of data.result?.warnings ?? []) console.log(`  Warning: ${w}`);

        if (node && node.status !== "launched") process.exitCode = 1;
      } catch (err) {
        // A fork the client stopped waiting for may still finish (the client never resends a POST that may have arrived): the
        // shared words say the outcome is unknown, and this names where the result shows.
        // The check reads the daemon fork talked to (this shell's own): with another host selected, `rig ps` would read that host instead,
        // so the existing per-command override keeps it here.
        const ps = readSelectedHost() === "local" ? "rig ps --nodes -A" : "OPENRIG_HOST_SELECTED=local rig ps --nodes -A";
        const check = `the fork may still finish after this command stops waiting; look for the new seat ${opts.pod}.${opts.member} in rig ${opts.rig} with ${ps} before you run rig fork again.`;
        if (!renderCaughtTransportError(err, opts.json ?? false, check)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  return cmd;
}
