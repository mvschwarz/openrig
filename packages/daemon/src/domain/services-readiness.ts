import type { ComposeServicesAdapter, ComposeServiceStatus } from "../adapters/compose-services-adapter.js";
import type { RigServicesWaitTarget } from "./types.js";

export interface WaitTargetResult {
  target: RigServicesWaitTarget;
  status: "healthy" | "unhealthy" | "pending";
  detail: string | null;
}

/**
 * Shared readiness evaluator. ONE place for wait-target evaluation and derived
 * env health logic.
 *
 * Shipped consumers:
 * - boot-time health gate (ServiceOrchestrator.boot)
 * - on-demand receipt capture (ServiceOrchestrator.captureReceipt → env route)
 *
 * Deferred:
 * - background health monitor (not yet implemented)
 * - rig ps env summary (not yet implemented)
 */
export async function evaluateWaitTargets(
  targets: RigServicesWaitTarget[],
  adapter: ComposeServicesAdapter,
  composeStatuses?: ComposeServiceStatus[],
): Promise<WaitTargetResult[]> {
  const results: WaitTargetResult[] = [];

  for (const target of targets) {
    if (target.url) {
      // HTTP probe
      const ok = await adapter.probeHttp(target.url);
      results.push({
        target,
        status: ok ? "healthy" : "unhealthy",
        detail: ok ? null : `HTTP probe failed: ${target.url}`,
      });
    } else if (target.tcp) {
      // TCP probe
      const check = await adapter.checkTcp(target.tcp);
      results.push({
        target,
        status: check.ok ? "healthy" : "unhealthy",
        detail: check.ok ? null : tcpFailureDetail(target.tcp, check.reason),
      });
    } else if (target.condition === "healthy" && target.service) {
      // Every replica must be healthy. An unhealthy replica takes priority
      // over a starting replica, regardless of Compose's row order.
      const rows = composeStatuses?.filter((s) => s.name === target.service) ?? [];
      // Compose ps --all also includes past runs. Keep exits visible when
      // nothing is running, without letting an old exit block a new run.
      const replicas = rows.some((s) => s.state === "running")
        ? rows.filter((s) => s.state !== "exited" && s.state !== "dead")
        : rows;
      const known = replicas.filter((s) => s.kind !== "unknown");
      const svc = known.find((s) => s.health !== "healthy" && s.health !== "starting")
        ?? known.find((s) => s.health === "starting")
        ?? known[0];
      if (known.length < replicas.length && (!svc || svc.health === "healthy")) {
        // A container that may be a one-off of docker compose run neither satisfies the wait nor fails it.
        results.push({ target, status: "pending", detail: `Service '${target.service}': docker inspect didn't say whether a container is a replica or a one-off of docker compose run` });
      } else if (!svc) {
        results.push({ target, status: "unhealthy", detail: `Service '${target.service}' not found in compose status` });
      } else if (svc.health === "healthy") {
        results.push({ target, status: "healthy", detail: null });
      } else {
        results.push({ target, status: svc.health === "starting" ? "pending" : "unhealthy", detail: `Service '${target.service}' health: ${svc.health ?? svc.state}` });
      }
    } else {
      results.push({ target, status: "unhealthy", detail: "Unknown wait target type" });
    }
  }

  return results;
}

/** Say why a TCP wait target failed, so a malformed target doesn't read like a closed port. */
function tcpFailureDetail(tcp: string, reason: "malformed" | "unreachable" | "named_port_needs_nc"): string {
  switch (reason) {
    case "malformed":
      return `TCP probe failed: ${tcp} is not host:port with a port from 1 to 65535 or a service name`;
    case "named_port_needs_nc":
      return `TCP probe failed: ${tcp} uses a named port, which needs nc on PATH. Install nc or use a numeric port`;
    case "unreachable":
      return `TCP probe failed: ${tcp}`;
  }
}

/** Derive overall env health from wait target results. */
export function deriveEnvHealth(results: WaitTargetResult[]): "healthy" | "degraded" | "unhealthy" {
  if (results.length === 0) return "healthy";
  const allHealthy = results.every((r) => r.status === "healthy");
  if (allHealthy) return "healthy";
  const anyHealthy = results.some((r) => r.status === "healthy");
  return anyHealthy ? "degraded" : "unhealthy";
}
