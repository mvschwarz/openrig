// How a cross-host queue create reaches the host a destination names, as one set of decisions that the queue's create
// path and the reply hint a delivered message shows both use. Moved unchanged from routes/queue.ts's create and
// forward helpers (#1642 learned bindings, #3269 pull delivery), so a hint can't describe a route the create path wouldn't take.

import { resolveHost, resolvePullReceiver, type HostRegistry, type HostRegistryLoadResult, type HttpHostEntry } from "./hosts-registry-reader.js";
import { eligibleQueueBindings, ineligibleBindingDetail, type LearnedHostBindingsFile } from "./learned-host-bindings.js";

/** #3269: the registry entry id of the host this token names when that host receives queue rows by pull; null for an
 *  ordinary entry or an unknown token. */
export function pullReceiverId(registry: HostRegistry, token: string, learned: LearnedHostBindingsFile): string | null {
  const direct = resolvePullReceiver(registry, token);
  if (direct) return direct.id;
  // A host's self-id can also name an entry through this daemon's learned bindings, as it does for a push: a
  // pull-delivered entry reached that way is staged too, never pushed to its address.
  const resolved = resolveHost(registry, token, eligibleQueueBindings(registry, learned));
  return resolved.ok && resolved.host.queue_delivery === "pull" ? resolved.host.id : null;
}

/** #3269: a write other than create (a handoff) for a host that receives by pull: only creates are staged, so it's
 *  refused before anything is written, never pushed to that entry's address. */
export function pullDeliveredRefusal(registry: HostRegistry, hostId: string, resolved: { queue_delivery?: "pull" } | null): string | null {
  if (resolvePullReceiver(registry, hostId) || resolved?.queue_delivery === "pull") {
    return `host '${hostId}' receives queue rows by pull (queue_delivery: pull): only rig queue create is staged for it; this write isn't sent`;
  }
  return null;
}

export type QueueWriteHost =
  | { ok: true; host: HttpHostEntry }
  | { ok: false; detail: string; failureClass: "unsupported-transport" | "unknown-host" };

/** The http entry a pushed queue write goes to, or why there is none, decided before anything is sent. */
export function resolveQueueWriteHost(registry: HostRegistry, hostId: string, learned: LearnedHostBindingsFile): QueueWriteHost {
  return resolveQueueHost(registry, hostId, learned, "writes");
}

/** The http entry this daemon reads one of a host's queue items from (a park's blocker on that host), by the same rules
 *  as a write: a pull receiver or an SSH entry has no address to read from. */
export function resolveQueueReadHost(registry: HostRegistry, hostId: string, learned: LearnedHostBindingsFile): QueueWriteHost {
  return resolveQueueHost(registry, hostId, learned, "reads");
}

function resolveQueueHost(registry: HostRegistry, hostId: string, learned: LearnedHostBindingsFile, verb: "writes" | "reads"): QueueWriteHost {
  // #1642: this daemon's own learned bindings (its home's host-bindings.json) let a host's self-id
  // name one of its registry entries, but only bindings that still match their entry. Any other
  // binding leaves the refusal in place, before anything is forwarded, with the reason it isn't used.
  const resolved = resolveHost(registry, hostId, eligibleQueueBindings(registry, learned));
  const pullOnly = pullDeliveredRefusal(registry, hostId, resolved.ok ? resolved.host : null);
  if (pullOnly) {
    return { ok: false, failureClass: "unsupported-transport", detail: verb === "writes" ? pullOnly
      : `host '${hostId}' receives queue rows by pull (queue_delivery: pull), so it has no address its items can be read from` };
  }
  if (!resolved.ok) {
    const unused = ineligibleBindingDetail(registry, learned, hostId);
    return { ok: false, detail: unused ? `${resolved.error} ${unused}` : resolved.error, failureClass: "unknown-host" };
  }
  if (resolved.host.transport !== "http") {
    return {
      ok: false,
      detail: `host '${hostId}' is SSH-declared; cross-host queue ${verb} require an http-transport registry entry (url; bearer optional)`,
      failureClass: "unsupported-transport",
    };
  }
  return { ok: true, host: resolved.host };
}

/** Whether this machine has a route for a command, decided from its own registry and learned bindings only (no
 *  network call). `none` is known: no hosts.yaml (ENOENT), or no entry the command could use. `staged`: a queue create
 *  is staged here for a pull receiver and reaches it only if that machine pulls it, which isn't known here.
 *  `unknown`: the registry exists but couldn't be read, parsed or validated. */
export type ReplyRoute = "route" | "staged" | "none" | "unknown";

/** `rig queue create --destination <person>@<host>` from this machine, as the create path decides it: staged for a pull
 *  receiver, else pushed to an http entry (by id, declared hostId or an eligible learned binding). */
export function queueCreateRoute(token: string, registry: HostRegistryLoadResult, learned: LearnedHostBindingsFile): ReplyRoute {
  if (!registry.ok) return registry.missing ? "none" : "unknown";
  if (pullReceiverId(registry.registry, token, learned)) return "staged";
  return resolveQueueWriteHost(registry.registry, token, learned).ok ? "route" : "none";
}

/** `rig send <member>@<rig>@<host>` from this machine, as the CLI decides it (cross-host-target.ts resolveCrossHostTarget,
 *  then send.ts runCrossHostSend): the suffix resolves an ssh or http entry by id, declared hostId or any learned binding
 *  in this home's host-bindings.json. A pull receiver has no address, so it's no send route. */
export function sendRoute(token: string, registry: HostRegistryLoadResult, learned: LearnedHostBindingsFile): ReplyRoute {
  if (!registry.ok) return registry.missing ? "none" : "unknown";
  const bindings = Object.fromEntries(Object.entries(learned.bindings).map(([alias, b]) => [alias, { hostId: b.hostId }]));
  return resolveHost(registry.registry, token, bindings).ok ? "route" : "none";
}
