import { DaemonClient } from "./client.js";
import { loadHostRegistry, resolveHost, type HostRegistry } from "./host-registry.js";
import { loadHostBindings, describeBindingConflict, type HostBindingsFile } from "./host-bindings.js";

/**
 * OPR.0.4.6.MH4 §4 — the host-qualified TARGET sugar + precedence contract,
 * uniform across the cross-host coordination verbs (send / capture /
 * transcript; broadcast has NO session-target operand — its positional is
 * message text, which must never be sugar-parsed — so it takes `--host` +
 * the persisted selection only).
 *
 * 0.8.2: an agent's address is `pod-seat@rig@location`; `@<network id>` is
 * added only to leave a network. A 3-part target `X@Y@L` resolves in this
 * order (CLI edge ONLY — the daemon never sees a 3-part session string):
 *   1. `L` is this daemon's own self-host id: this machine (the suffix is
 *      stripped, no cross-host route). So is a location an account names
 *      this computer by on one of its networks (the daemon's enrollments
 *      say it, in the network view), checked once steps 2 and 3 match
 *      nothing and there's no --host, so a target that names a registered
 *      host, or goes to an explicit one, never waits on that read.
 *   2. `L` equals a registry entry's KNOWN MACHINE ID — its declared `hostId`,
 *      then a learned binding's — across the whole registry: that host. One
 *      machine listed twice (an ssh and an http entry, say) is the entry whose
 *      own id is also `L` when there is one: the one the person typed.
 *   3. `L` equals a registry entry's alias `id`: that host, as today. These
 *      verbs never reach the network, so an alias keeps routing whatever
 *      machine id its entry has learned, and a `notice` says what was reached:
 *      the machine the alias names when its id is known (it isn't a machine
 *      named `L`), or, on a machine with an active network binding, that its
 *      id isn't known yet, so `L` might also name a machine on that network.
 *      With no network here there's nothing to mistake it for, and nothing
 *      is said; when the network connections can't be read, the route is
 *      said and so is what wasn't checked. An explicit `--host` is the
 *      person's own choice and gets no notice.
 *   4. Anything else (a mistyped host, another machine on the network, a
 *      provider location like `claude`): when this machine has an ACTIVE
 *      network binding the target is refused in words (the network carries
 *      work, not terminal input; the words name `rig queue create`). With no
 *      active binding the string passes through UNCHANGED with the loud
 *      `hint`, exactly as before.
 * A 4-part target `X@Y@L@N` names the network `N`: when `N` is the network
 * of an active binding here it is stripped and the steps above apply to
 * `X@Y@L`; otherwise it is refused (crossing networks isn't supported yet).
 * With an explicit `--host`, `N` is checked only when `L` names a machine here
 * (steps 1-3); a location nothing here knows goes to that host as the whole
 * address, `@N` included, and that host resolves it.
 * A target with more parts than that isn't an address and is refused.
 *
 * The network view is read lazily, only when a target needs it (an alias
 * whose machine id isn't known, a location nothing here knows, or a 4-part
 * target as above), through the injected loader. When the daemon can't say which
 * bindings exist, nothing is refused on that: these verbs never reach the
 * network, so the target goes as it would off a network, and a `notice`
 * says the network connections couldn't be read.
 *
 * Reserved ids (kernel/host/local) can never be registered
 * (RESERVED_HOST_IDS), so `@kernel`/`@host` human-seat forms can never be
 * captured by the sugar.
 *
 * Precedence (the caller composes with the persisted selection):
 *   explicit `--host` > target sugar > persisted selection
 *   (`resolveEffectiveHost`). `--host X` + sugar `@Y` where X≠Y is a
 *   structured conflict — never a silent precedence pick. The same host
 *   named twice is fine. `--host` itself stays the explicit transport
 *   selector, resolved as before.
 */
export interface CrossHostTargetResolution {
  ok: true;
  /** The target with any matched host qualifier stripped. */
  target: string;
  /** The sugar-derived host id (registered suffix), if any. */
  sugarHost: string | undefined;
  /** The qualifier explicitly names this host, overriding a persisted remote selection. */
  localHost?: boolean;
  /**
   * Loud-failure hint when the target was 3-part-SHAPED but the suffix
   * matched no registered host. Callers append it to failure surfaces for
   * this target; it never changes behavior on success paths.
   */
  hint: string | undefined;
  /**
   * Non-fatal loud surface: set when resolution went through a registry entry whose LEARNED
   * identity binding has a recorded contradiction (the known_hosts loud-fail property). Callers
   * print it to stderr and proceed — a contradiction warns, it never blocks.
   */
  warning?: string;
  /**
   * Words about the route taken, which callers print to stderr and proceed: when the target's location
   * matched a registry entry only by its alias, the machine it reached, or that its machine id isn't
   * known yet so it can't be confirmed; and when this machine's network connections couldn't be read,
   * that they weren't (one line each).
   */
  notice?: string;
}

export interface CrossHostTargetConflict {
  ok: false;
  error: string;
}

/** One of this machine's network bindings, as GET /api/network/bindings lists it. */
export interface CrossHostNetworkBinding {
  state: string;
  /** The bare network id (`net…`), or null when the binding hasn't learned it yet. */
  networkId: string | null;
}

/** What the daemon says about this machine's network bindings, and the locations accounts name this computer by on its
 *  networks (each active enrollment's, when its account names one), or why it couldn't be read. */
export type CrossHostNetworkView =
  | { ok: true; bindings: readonly CrossHostNetworkBinding[]; locations?: readonly string[] }
  | { ok: false; error: string };

export type CrossHostNetworkLoader = () => Promise<CrossHostNetworkView>;

/** Read this machine's network bindings, and its locations on its networks, from its daemon. Only a 200 with a
 *  `bindings` list counts as read. */
export async function loadCrossHostNetworkView(client: Pick<DaemonClient, "get">): Promise<CrossHostNetworkView> {
  try {
    const res = await client.get<{ bindings?: unknown; installations?: unknown; error?: unknown }>("/api/network/bindings");
    if (res.status >= 400) {
      const why = typeof res.data?.error === "string" && res.data.error.length > 0 ? `: ${res.data.error}` : "";
      return { ok: false, error: `the daemon answered HTTP ${res.status}${why}` };
    }
    const list = res.data?.bindings;
    if (!Array.isArray(list)) return { ok: false, error: "the daemon's answer had no list of network connections" };
    const bindings = list
      .filter((b): b is Record<string, unknown> => b !== null && typeof b === "object")
      .map((b) => ({
        state: typeof b["state"] === "string" ? b["state"] : "",
        networkId: typeof b["networkId"] === "string" && b["networkId"].length > 0 ? b["networkId"] : null,
      }));
    // The same answer lists the active enrollments, each with the location its account names this computer by, if any.
    const enrollments = Array.isArray(res.data?.installations) ? res.data.installations : [];
    const locations = [...new Set(enrollments.flatMap((i) => {
      const location = i !== null && typeof i === "object" ? (i as Record<string, unknown>)["location"] : undefined;
      return typeof location === "string" && location.length > 0 ? [location] : [];
    }))];
    return { ok: true, bindings, ...(locations.length > 0 ? { locations } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const defaultNetworkLoader: CrossHostNetworkLoader = () => loadCrossHostNetworkView(new DaemonClient());

/** Refused for send, capture and transcript: the location matches nothing here, and this machine is on a network. */
function networkAddressRefusal(address: string, location: string): string {
  return `'${location}' isn't a machine this one knows. If \`${address}\` is on your network, give it work with \`rig queue create --destination ${address}\`.`;
}

/** Said beside a target sent on when this machine's network connections couldn't be read: what wasn't checked. */
function networkUnreadNotice(error: string, unchecked: string): string {
  return `This machine's network connections couldn't be read from its daemon (${error}), so OpenRig didn't check ${unchecked}.`;
}

/** How a notice names what went through the alias: work sent (send, queue writes), or a read reached (capture, transcript). */
export type AliasRouteWord = "Sent" | "Reached";

/** The alias route taken for an entry whose machine id isn't known yet, on a machine that's on a network: never silent. */
export function unconfirmedAliasNotice(alias: string, word: AliasRouteWord = "Sent"): string {
  return `${word} through your registered host '${alias}'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine '${alias}' on your network. To choose it explicitly, use --host ${alias}. To learn its id, run rig host doctor ${alias}.`;
}

/** The alias route taken for an entry whose machine id isn't known yet, when this machine's network connections couldn't be
 *  read: what was reached, never that this machine is on a network (an unread line beside it says what wasn't checked). */
export function unreadAliasNotice(alias: string, word: AliasRouteWord = "Sent"): string {
  return `${word} through your registered host '${alias}', whose machine id isn't known yet. To choose it explicitly, use --host ${alias}. To learn its id, run rig host doctor ${alias}.`;
}

/** The alias route taken for an entry whose known machine id is a different string: names that machine. */
export function knownMachineAliasNotice(alias: string, machineId: string, seatAtRig: string, word: AliasRouteWord = "Sent"): string {
  return `${word} through your registered host '${alias}', which is the machine '${machineId}', not a machine named '${alias}'. To reach a different machine, use its address ${seatAtRig}@<machine id>.`;
}

/** The registry entry (by alias id) whose KNOWN MACHINE ID is `location`: the entry whose own id is also `location` (one machine
 *  listed twice is the entry the person typed), then a declared `hostId`, then a learned binding, as resolveHost orders them. */
function canonicalEntryId(
  registry: HostRegistry,
  location: string,
  learned: HostBindingsFile["bindings"],
): string | undefined {
  // Direct entries before reverse ones at each step, and hosts.yaml order within them, as resolveHost picks.
  const entries = [...registry.hosts, ...(registry.reverseHosts ?? [])];
  return entries.find((h) => h.id === location && (h.hostId ?? learned[h.id]?.hostId) === location)?.id
    ?? entries.find((h) => h.hostId === location)?.id
    // A learned id counts only for an entry that declares none: a declared hostId is the machine's id, as in the first step.
    ?? entries.find((h) => h.hostId === undefined && learned[h.id]?.hostId === location)?.id;
}

export async function resolveCrossHostTarget(
  rawTarget: string,
  explicitHost: string | undefined,
  registryLoader?: () => ReturnType<typeof loadHostRegistry>,
  selfHostId?: string | undefined | null,
  bindingsLoader?: () => HostBindingsFile,
  networkLoader?: CrossHostNetworkLoader,
  /** "Reached" for capture and transcript, which read through the host; "Sent" (the default) for send. */
  routeWord: AliasRouteWord = "Sent",
): Promise<CrossHostTargetResolution | CrossHostTargetConflict> {
  const parts = rawTarget.split("@");
  if (parts.length < 3) {
    return { ok: true, target: rawTarget, sugarHost: undefined, hint: undefined };
  }
  const notAnAddress = `'${rawTarget}' isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network.`;
  if (parts.length > 4) return { ok: false, error: notAnAddress };

  // The network view is read at most once, and only when a target needs it. One the daemon can't give refuses nothing
  // (these verbs never reach the network): the target goes on as it would off a network, and that's said once.
  let view: Promise<CrossHostNetworkView> | undefined;
  const network = () => (view ??= (networkLoader ?? defaultNetworkLoader)());
  let unread: string | undefined;
  /** The route's words, one line each, for the caller to print. */
  const noticed = (...lines: Array<string | undefined>): { notice?: string } => {
    const said = [...lines, unread].filter((line): line is string => line !== undefined);
    return said.length > 0 ? { notice: said.join("\n") } : {};
  };

  let target = rawTarget;
  /** For `X@Y@L@N`: whether N is this machine's network, as a refusal, or undefined to go on (with `unread` set when unknown). */
  let networkPartRefusal: (() => Promise<CrossHostTargetConflict | undefined>) | undefined;
  if (parts.length === 4) {
    if (parts.some((p) => p.length === 0)) return { ok: false, error: notAnAddress };
    const networkId = parts[3]!;
    target = parts.slice(0, 3).join("@");
    const stripped = target;
    networkPartRefusal = async () => {
      const known = await network();
      if (!known.ok) {
        // Whether it's this machine's network can't be told, so the address goes on without it.
        unread = networkUnreadNotice(known.error, `that '${networkId}' is your network`);
        return undefined;
      }
      const active = known.bindings.filter((b) => b.state === "active");
      if (active.some((b) => b.networkId === networkId)) return undefined;
      const named = `'${rawTarget}' names the network '${networkId}'`;
      const ids = [...new Set(active.map((b) => b.networkId).filter((id): id is string => id !== null))];
      const unlearned = active.some((b) => b.networkId === null);
      const where = active.length === 0
        ? "but this machine isn't connected to any network"
        : unlearned
          ? `and this machine has a network connection whose network id OpenRig hasn't learned yet, so it can't tell whether that's '${networkId}'`
          : `but this machine is connected only to ${ids.map((id) => `'${id}'`).join(", ")}`;
      return { ok: false, error: `${named}, ${where}. Crossing networks isn't supported yet. For a seat on your own network, use ${stripped}.` };
    };
    // Without --host the network is checked first, as before. With --host it's checked only once L names a machine here
    // (below): a location nothing here knows goes to that host as the whole address, which that host resolves.
    if (explicitHost === undefined) {
      const refusal = await networkPartRefusal();
      if (refusal) return refusal;
      networkPartRefusal = undefined;
    }
  }

  const lastAt = target.lastIndexOf("@");
  const base = target.slice(0, lastAt);
  const suffix = target.slice(lastAt + 1);

  const unregisteredHint = suffix.length > 0
    ? `no registered host '${suffix}' — if '${suffix}' is another machine's self-id (the address a cross-host message shows), `
      + `run \`rig host doctor <alias>\` for that machine's entry if it uses http (it learns the id), or set \`hostId: ${suffix}\` on that entry in hosts.yaml (any transport); `
      + `\`rig host ls\` lists the registered hosts`
    : undefined;

  if (suffix.length === 0 || base.length === 0) {
    return { ok: true, target, sugarHost: undefined, hint: unregisteredHint };
  }

  // 51-09 increment 3 (arch ruling 2e1b737f): a suffix EQUAL to the daemon's
  // LITERAL boot-reconciled self-host id routes HOME — the CLI-edge twin of the
  // daemon's resolvesToLocalHost. Local reply hints are bare since the 2026-08-27
  // root invariant, but a CROSS-HOST arrival's reply hint still carries the origin
  // triple — a reply to it from the origin's own host copies `member@rig@selfId`,
  // and without this strip that 3-part string would dead-letter as
  // unknown_destination_rig (the reverse dead-letter). C2: LITERAL, case-SENSITIVE self-id match ONLY — no
  // alias/prefix/registry fallback, never 'local' aliasing (matches
  // resolvesToLocalHost's self-id branch). A NON-self suffix is NOT matched here
  // and goes on to the registry steps below. C1 fail-open: when selfHostId is
  // absent (daemon down / pre-reconcile / unknown), this branch is skipped.
  /** The location is this computer: the suffix is stripped, with no cross-host route (a local send). */
  const thisComputer = async (): Promise<CrossHostTargetResolution | CrossHostTargetConflict> => {
    const refusal = await networkPartRefusal?.();
    if (refusal) return refusal;
    if (explicitHost !== undefined && explicitHost !== suffix) {
      return {
        ok: false,
        error: `ambiguous host: --host ${explicitHost} conflicts with the target's host qualifier @${suffix} — name one host`,
      };
    }
    // Routes home: strip the self-suffix, no cross-host sugarHost (local send).
    return { ok: true, target: base, sugarHost: undefined, localHost: true, hint: undefined, ...noticed() };
  };
  if (typeof selfHostId === "string" && selfHostId.length > 0 && suffix === selfHostId) return thisComputer();

  const loader = registryLoader ?? loadHostRegistry;
  const registry = loader();
  if (registry.ok) {
    // Sidecar-learned bindings join the match set (fail-open — a missing/corrupt sidecar is just an empty set).
    const bindings = (bindingsLoader ?? loadHostBindings)().bindings;
    // Canonical first: a known machine id names that machine before any alias spelled the same way does.
    const canonicalId = canonicalEntryId(registry.registry, suffix, bindings);
    const aliasEntry = canonicalId === undefined
      ? [...registry.registry.hosts, ...(registry.registry.reverseHosts ?? [])].find((h) => h.id === suffix)
      : undefined;
    const entryId = canonicalId ?? aliasEntry?.id;
    if (entryId !== undefined) {
      const refusal = await networkPartRefusal?.();
      if (refusal) return refusal;
      // TWO SPELLINGS OF ONE HOST ARE NOT A CONFLICT. `--host remote-host` beside a target suffix of
      // `@host-84c37990` names the SAME machine once the suffix can match a join key — rejecting it
      // would punish an operator for pasting back the reply hint we printed them. Compare the
      // RESOLVED entries, not the raw strings. A genuinely different host, or an explicit host that
      // resolves to nothing, still conflicts loudly.
      const explicitResolved = explicitHost !== undefined
        ? resolveHost(registry.registry, explicitHost, bindings)
        : undefined;
      const namesSameEntry = explicitResolved?.ok === true && explicitResolved.host.id === entryId;
      if (explicitHost !== undefined && explicitHost !== suffix && !namesSameEntry) {
        return {
          ok: false,
          error: `ambiguous host: --host ${explicitHost} conflicts with the target's host qualifier @${suffix} — name one host`,
        };
      }
      // NORMALIZE TO THE ALIAS. Everything downstream treats sugarHost as a registry id and compares it
      // against `h.id`, so hand back the entry's alias, not what was typed. A resolved entry whose learned
      // binding carries a recorded contradiction warns loudly (never blocks).
      const binding = bindings[entryId];
      const warning = binding?.conflict ? describeBindingConflict(entryId, binding) : undefined;
      // The alias route is taken (these verbs never reach the network) and said, unless --host chose it (--host is the
      // explicit selector): the machine the alias names when its id is known, which isn't a machine named L (a match on
      // that id was taken above). When its id isn't known yet, L could be mistaken for a machine on a network only where
      // this machine is on one, so that's said only with an active binding here. A view that can't be read refuses
      // nothing: the route is said, and one line says whether L is another machine on a network wasn't checked.
      let aliasNotice: string | undefined;
      if (aliasEntry !== undefined && explicitHost === undefined) {
        const knownId = aliasEntry.hostId ?? binding?.hostId;
        if (knownId !== undefined) {
          aliasNotice = knownMachineAliasNotice(suffix, knownId, base, routeWord);
        } else {
          const known = await network();
          if (known.ok && known.bindings.some((b) => b.state === "active")) aliasNotice = unconfirmedAliasNotice(suffix, routeWord);
          else if (!known.ok) {
            aliasNotice = unreadAliasNotice(suffix, routeWord);
            unread ??= networkUnreadNotice(known.error, `whether a machine on a network is also called '${suffix}'`);
          }
        }
      }
      return { ok: true, target: base, sugarHost: entryId, hint: undefined, ...(warning ? { warning } : {}), ...noticed(aliasNotice) };
    }
  }

  // The location matches nothing this machine knows. --host is the explicit transport selector: the address goes to that
  // host unchanged (with its @<network id>, if it has one), as it did before 0.8.2, and that host resolves its location.
  // Without one, whether this machine is on a network decides.
  if (explicitHost !== undefined) return { ok: true, target: rawTarget, sugarHost: undefined, hint: unregisteredHint, ...noticed() };
  const known = await network();
  // A location an account names this computer by on one of its networks is this computer, as its own id is.
  if (known.ok && known.locations?.includes(suffix)) return thisComputer();
  if (!known.ok) {
    // These verbs never reach the network, so a view that can't be read refuses nothing: today's pass-through and hint, said.
    unread ??= networkUnreadNotice(known.error, `whether '${suffix}' is a machine on your network`);
    return { ok: true, target, sugarHost: undefined, hint: unregisteredHint, ...noticed() };
  }
  if (known.bindings.some((b) => b.state === "active")) {
    const unreadRegistry = registry.ok ? "" : ` This machine's host list couldn't be read: ${registry.error}`;
    return { ok: false, error: `${networkAddressRefusal(target, suffix)}${unreadRegistry}` };
  }
  // No network here: today's behaviour. The string passes through unchanged and the hint rides any failure.
  return { ok: true, target, sugarHost: undefined, hint: unregisteredHint };
}
