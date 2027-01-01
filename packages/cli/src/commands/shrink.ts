import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { resolveRigHandle } from "../rig-handle.js";
import { printKeptSkills, printSkillWarnings } from "./kept-skills-output.js";

type ShrinkResponse = {
  ok: boolean;
  status?: "ok" | "partial";
  rigId?: string;
  podId?: string;
  namespace?: string;
  removedLogicalIds?: string[];
  sessionsKilled?: number;
  fallbackDestination?: string;
  reroutedQitemIds?: string[];
  nodes?: Array<{
    logicalId: string;
    nodeId: string;
    status: "removed" | "failed";
    sessionsKilled: number;
    sessionKeptFor?: string;
    keptSkills?: string[];
    skillWarnings?: string[];
    error?: string;
  }>;
  error?: string;
};

export function shrinkCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("shrink").description("Remove an entire pod from a running rig");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rig>", "Target rig name or ID")
    .argument("<podRef>", "Pod namespace or pod ID")
    .option("--fallback <live-seat>", "Reroute active qitems to this running seat before removing the pod")
    .option("--json", "JSON output")
    .action(async (rigId: string, podRef: string, opts: { fallback?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const resolution = await resolveRigHandle(client, rigId);
      if (resolution.kind === "ambiguous") {
        const msg = `'${rigId}' matches ${resolution.ids.length} rigs. Refusing to remove pod: an ambiguous name could act on the wrong rig. Re-run with the specific id, e.g. ${resolution.ids.map((id) => `rig shrink ${id} ${podRef}`).join("  |  ")}`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, code: "rig_ambiguous", message: msg, candidates: resolution.ids }, null, 2));
        } else {
          console.error(msg);
        }
        process.exitCode = 1;
        return;
      }

      const resolvedRigId = resolution.kind === "resolved" ? resolution.id : rigId;

      const fallbackQuery = opts.fallback ? `?fallback=${encodeURIComponent(opts.fallback)}` : "";
      const res = await client.delete<ShrinkResponse>(
        `/api/rigs/${encodeURIComponent(resolvedRigId)}/pods/${encodeURIComponent(podRef)}${fallbackQuery}`,
      );
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.status >= 400 || (res.data.ok && res.data.status !== "ok")) process.exitCode = 1;
        return;
      }

      if ((res.data.reroutedQitemIds?.length ?? 0) > 0 && res.data.fallbackDestination) {
        console.log(`Rerouted ${res.data.reroutedQitemIds!.join(", ")} to ${res.data.fallbackDestination}`);
      }

      if (res.status >= 400) {
        console.error(res.data["error"] ?? `Shrink failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      if (res.data.status === "partial") {
        console.log(
          `Partially removed pod ${res.data.namespace} from rig ${res.data.rigId} (${res.data.removedLogicalIds?.length ?? 0} node(s), ${res.data.sessionsKilled} session killed)`
        );
        for (const node of res.data.nodes ?? []) {
          const icon = node.status === "removed" ? "OK" : "FAIL";
          const error = node.error ? ` — ${node.error}` : "";
          const kept = node.sessionKeptFor ? ` (session kept: owned by ${node.sessionKeptFor})` : "";
          console.log(`  [${icon}] ${node.logicalId}${kept}${error}`);
        }
        printNodeSkills(res.data.nodes ?? []);
        process.exitCode = 1;
        return;
      }

      console.log(
        `Removed pod ${res.data.namespace} from rig ${res.data.rigId} (${res.data.removedLogicalIds?.length ?? 0} node(s), ${res.data.sessionsKilled} session killed)`
      );
      for (const node of res.data.nodes ?? []) {
        if (node.sessionKeptFor) console.log(`  ${node.logicalId}: session kept, owned by ${node.sessionKeptFor}`);
      }
      printNodeSkills(res.data.nodes ?? []);
    });

  return cmd;
}

/** The skill files the removed members kept, and why any member's storage was kept whole, as `rig down` says them. */
function printNodeSkills(nodes: ReadonlyArray<{ keptSkills?: string[]; skillWarnings?: string[] }>): void {
  printKeptSkills(nodes.flatMap((node) => node.keptSkills ?? []));
  printSkillWarnings(nodes.flatMap((node) => node.skillWarnings ?? []));
}
