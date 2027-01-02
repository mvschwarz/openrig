import { isDeepStrictEqual } from "node:util";
import { printCommandError } from "../cli-error.js";
import { callerAncestors, callerOwnsPane, tmuxNamesServer, type CallerAncestors } from "../caller-pane.js";
import { Command } from "commander";
import { readOwnHostName, resolveEffectiveHost } from "../host-selection.js";
import { execSync } from "node:child_process";
import { DaemonClient, remoteDaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, resolveOriginSelfHostId, fetchSelfHostIdentity, statusGuardMessage } from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, selectableHostEntries, reverseViaLocalDaemon, hostDisplayTarget, hostRequestHeaders, classifyHttpFailedStep, classifyHttpError, type HttpHostEntry } from "../host-registry.js";
import { runCrossHostCommand, type RunCrossHostCommandOpts } from "../cross-host-executor.js";
import { emitCrossHostError, emitCrossHostFailure } from "../cross-host-cli-helpers.js";
import { ConfigStore } from "../config-store.js";
import { compactOutputEnabled } from "../queue-receipt.js";
import { shellQuote } from "../cross-host-executor.js";

interface WhoamiCliOptions {
  nodeId?: string;
  session?: string;
  host?: string;
  allHosts?: boolean;
  hosts?: string;
  json?: boolean;
  full?: boolean;
  verbose?: boolean;
  allPeers?: boolean;
}

export interface WhoamiDeps extends StatusDeps {
  /** Cross-host hooks; mirrors PsDeps/SendDeps shape. Tests inject mocks. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  crossHostRun?: (
    host: Parameters<typeof runCrossHostCommand>[0],
    argv: readonly string[],
    opts?: RunCrossHostCommandOpts,
  ) => ReturnType<typeof runCrossHostCommand>;
}

interface WhoamiIdentity {
  rigName: string;
  logicalId: string;
  attachmentType: string | null;
  podId: string | null;
  podNamespace?: string | null;
  memberId: string;
  sessionName: string | null;
  runtime: string;
  networkBinding?: { id: string; hubSeat: string; connection?: string | null; network?: string | null; hubUrl: string; requestExample?: string; instructions?: string };
}

interface WhoamiPeer {
  logicalId: string;
  sessionName: string | null;
  runtime: string;
  podNamespace?: string | null;
}

interface WhoamiEdge {
  kind: string;
  to?: { logicalId: string; sessionName: string | null };
  from?: { logicalId: string; sessionName: string | null };
}

interface WhoamiResult {
  resolvedBy: string;
  identity: WhoamiIdentity & Record<string, unknown>;
  peers: WhoamiPeer[];
  /** #2871: present only while `rig up` is still creating the team. */
  rosterState?: "building";
  edges: { outgoing: WhoamiEdge[]; incoming: WhoamiEdge[] };
  transcript: { enabled: boolean; path: string | null; tailCommand: string | null };
  contextUsage?: {
    availability: string;
    usedPercentage?: number | null;
    remainingPercentage?: number | null;
    contextWindowSize?: number | null;
    compactionUsedPercentage?: number | null;
  };
}

/**
 * OPR.0.4.0.27 — project the full whoami payload to the identity-recovery
 * ALLOWLIST (not a denylist: a future payload field defaults to --full and
 * cannot silently re-bloat the every-boot path). Carries exactly the fields the
 * boot + compaction-restore recovery contract treats as ground truth.
 */
function projectCompactWhoami(data: Record<string, unknown>, bounded?: BoundedPeers): Record<string, unknown> {
  const id = (data["identity"] ?? {}) as Record<string, unknown>;
  const peers = bounded ? bounded.peers : Array.isArray(data["peers"]) ? (data["peers"] as unknown[]) : [];
  const transcript = (data["transcript"] ?? {}) as Record<string, unknown>;
  return {
    resolvedBy: data["resolvedBy"],
    identity: {
      rigName: id["rigName"],
      nodeId: id["nodeId"],
      logicalId: id["logicalId"],
      podId: id["podId"],
      podNamespace: id["podNamespace"],
      memberId: id["memberId"],
      sessionName: id["sessionName"],
      senderAddress: id["senderAddress"],
      runtime: id["runtime"],
      // A seat with a network binding is told so in the compact form too: it's how it finds `rig network`.
      ...(id["networkBinding"] ? { networkBinding: id["networkBinding"] } : {}),
    },
    peers: peers.map((p) => {
      const peer = (p ?? {}) as Record<string, unknown>;
      return { logicalId: peer["logicalId"], sessionName: peer["sessionName"], runtime: peer["runtime"] };
    }),
    // KEEP: openrig-user SKILL.md documents peersNote as a required recovery field.
    peersNote: bounded ? bounded.note : data["peersNote"],
    // #2871: while `rig up` is still creating the team, say so, as the daemon does.
    ...(data["rosterState"] !== undefined ? { rosterState: data["rosterState"] } : {}),
    ...(bounded ? { peersOmitted: bounded.omitted } : {}),
    // edges already carry only kind + to/from {logicalId, sessionName}.
    edges: data["edges"],
    transcript: { path: transcript["path"], tailCommand: transcript["tailCommand"] },
  };
}

export interface BoundedPeers {
  peers: unknown[];
  omitted: number;
  /** The daemon's own note when every peer fits; otherwise what was left out and how to list it. */
  note: unknown;
}

/**
 * Slice 15 (OPR.0.7.0.15) P5 — with `output.compact` on, compact `--json` lists at most `bound` peers so the
 * every-boot call stays small as a rig grows. Edge peers (either direction) come first, then peers in the
 * seat's own pod, then the rest, each in the daemon's roster order. Nothing is silently missing: the note
 * says how many were left out and the exact command that lists them all, and `edges` stays complete. When
 * every peer fits, the roster and the daemon's note pass through unchanged, so a small rig pays only for
 * `peersOmitted: 0`.
 */
export function boundPeers(data: Record<string, unknown>, bound: number, allPeersCommand: string): BoundedPeers {
  const peers = Array.isArray(data["peers"]) ? (data["peers"] as Array<Record<string, unknown> | null>) : [];
  if (peers.length <= bound) return { peers, omitted: 0, note: data["peersNote"] };
  const id = (data["identity"] ?? {}) as Record<string, unknown>;
  const edges = (data["edges"] ?? {}) as { outgoing?: WhoamiEdge[]; incoming?: WhoamiEdge[] };
  const linked = new Set<unknown>([
    ...(Array.isArray(edges.outgoing) ? edges.outgoing : []).map((edge) => edge?.to?.logicalId),
    ...(Array.isArray(edges.incoming) ? edges.incoming : []).map((edge) => edge?.from?.logicalId),
  ]);
  const ownPod = id["podId"] ?? null;
  const tier = (peer: Record<string, unknown> | null): number => {
    if (linked.has(peer?.["logicalId"])) return 0;
    if (ownPod !== null && peer?.["podId"] === ownPod) return 1;
    return 2;
  };
  const ordered = [0, 1, 2].flatMap((t) => peers.filter((peer) => tier(peer) === t));
  const shown = ordered.slice(0, bound);
  const omitted = peers.length - shown.length;
  // #2871: while `rig up` is still building the team, the daemon's note opens with that; keep it first, and don't call
  // the edges complete.
  const daemonNote = typeof data["peersNote"] === "string" ? data["peersNote"] : "";
  const building = data["rosterState"] === "building";
  const opening = building && daemonNote.includes("peers = ") ? daemonNote.slice(0, daemonNote.indexOf("peers = ")) : "";
  const note = `${opening}peers = ${shown.length} of this rig's ${peers.length} (roster excluding self; edge peers first, then your pod, then roster order; `
    + `bound output.whoami_peers=${bound}); ${omitted} not shown; all: ${allPeersCommand}; `
    + `edges = directional relationships (${building ? "the ones written so far" : "always complete"}); use \`rig ps --nodes\` for node inventory including self + live state`;
  return { peers: shown, omitted, note };
}

/** The bound from `output.whoami_peers`, by the config store's own resolution; the default if unreadable. */
function whoamiPeersBound(): number {
  try {
    const value = new ConfigStore().get("output.whoami_peers");
    return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 8;
  } catch {
    return 8;
  }
}

type TmuxExecFn = (cmd: string) => string;

/** A pane id as one shell word for tmuxExec's shell: single-quoted for a POSIX shell (no `$(...)` or other expansion
 *  inside), double-quoted on Windows, whose cmd.exe doesn't treat single quotes as quoting. */
function paneWord(pane: string): string {
  return process.platform === "win32" ? JSON.stringify(pane) : shellQuote(pane);
}

// tmux's stderr (an unset @rigged_* option, no server) rides the thrown error; callers fall through.
const defaultTmuxExec: TmuxExecFn = (cmd: string) => execSync(cmd, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 1_000 }).trim();

function buildPartialWhoamiResult(source: { nodeId?: string; sessionName?: string }): Record<string, unknown> {
  return {
    resolvedBy: source.nodeId ? "node_id" : "session_name",
    partial: true,
    daemonReachable: false,
    identity: {
      rigId: null,
      rigName: null,
      nodeId: source.nodeId ?? null,
      logicalId: null,
      attachmentType: null,
      podId: null,
      podNamespace: null,
      podLabel: null,
      memberId: null,
      memberLabel: null,
      sessionName: source.sessionName ?? null,
      runtime: null,
      cwd: null,
      agentRef: null,
      profile: null,
      resolvedSpecName: null,
      resolvedSpecVersion: null,
    },
    peers: [],
    edges: { outgoing: [], incoming: [] },
    transcript: { enabled: false, path: null, tailCommand: null },
  };
}

/**
 * Resolve the current session identity using the approved resolution chain:
 * 1. --node-id flag
 * 2. --session flag
 * 3. OPENRIG_NODE_ID env
 * 4. OPENRIG_SESSION_NAME env
 * 5. TMUX_PANE → @rigged_node_id tmux metadata
 * 6. TMUX_PANE → @rigged_session_name tmux metadata
 * 7. TMUX_PANE → tmux display-message (raw session name)
 * 8. fail
 * Steps 5-7 apply only to the caller's own pane (callerOwnsPane): with TMUX set, tmux asks the caller's own server;
 * without it, the default server, whose pane with that id may be another seat, so it counts only when its process is
 * one of this command's own. Otherwise the identity is unknown, never another seat's.
 */
export function resolveIdentitySource(
  opts: { nodeId?: string; session?: string },
  tmuxExec: TmuxExecFn = defaultTmuxExec,
  ancestors: CallerAncestors = callerAncestors,
): { nodeId?: string; sessionName?: string } | null {
  if (opts.nodeId) return { nodeId: opts.nodeId };
  if (opts.session) return { sessionName: opts.session };

  const envNodeId = readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID");
  const envSessionName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  if (envNodeId) {
    return {
      nodeId: envNodeId,
      ...(envSessionName ? { sessionName: envSessionName } : {}),
    };
  }
  if (envSessionName) return { sessionName: envSessionName };

  // TMUX_PANE fallback — try OpenRig metadata first, then raw session name
  const tmuxPane = process.env["TMUX_PANE"];
  const panePid = (pane: string) => {
    const value = tmuxExec(`tmux display-message -p -t ${paneWord(pane)} "#{pane_pid}"`);
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  if (tmuxPane && callerOwnsPane(tmuxPane, { panePid, ancestors })) {
    // Step 5: @rigged_node_id metadata (strongest adopted-session anchor)
    try {
      const nodeId = tmuxExec(`tmux show-option -v -t ${paneWord(tmuxPane)} @rigged_node_id`);
      if (nodeId) return { nodeId };
    } catch { /* metadata not set — continue */ }

    // Step 6: @rigged_session_name metadata
    try {
      const sessionName = tmuxExec(`tmux show-option -v -t ${paneWord(tmuxPane)} @rigged_session_name`);
      if (sessionName) return { sessionName };
    } catch { /* metadata not set — continue */ }

    // Step 7: raw tmux session name (weakest fallback)
    try {
      // On Windows, psmux can resolve a bare pane target on the default server.
      // Without a target, it uses the calling pane's TMUX socket.
      const target = process.platform === "win32" && process.env["TMUX"] ? "" : ` -t ${paneWord(tmuxPane)}`;
      const sessionName = tmuxExec(`tmux display-message -p${target} "#{session_name}"`);
      if (sessionName) return { sessionName };
    } catch {
      // tmux not available or pane not found — skip
    }
  }

  return null;
}

/** Enrich an identity miss using only the client that returned it; never discover or retry another daemon. */
export async function identityRoutingHint(client: DaemonClient): Promise<string> {
  let selfHostId: string | undefined;
  try {
    const health = await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs: 1_000 });
    if (health.status === 200 && typeof health.data?.selfHostId === "string" && health.data.selfHostId.trim()) {
      selfHostId = health.data.selfHostId;
    }
  } catch { /* A failed identity read must not replace the original error. */ }
  let location = "";
  try {
    const url = new URL(client.baseUrl);
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    location = ` at ${JSON.stringify(url.href)}`;
  } catch { /* Do not echo an unparseable URL that may contain credentials. */ }
  const daemon = selfHostId ? `daemon ${JSON.stringify(selfHostId)}` : "daemon (host ID unavailable)";
  return `Reached ${daemon}${location}. Seat routing may point to a different OpenRig install. `
    + "Compare OPENRIG_URL and OPENRIG_HOME in this shell with the daemon that launched this seat.";
}

export function whoamiCommand(depsOverride?: WhoamiDeps): Command {
  const cmd = new Command("whoami").description("Show current managed identity in an OpenRig topology");
  const getDeps = (): WhoamiDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .option("--node-id <id>", "Resolve by node ID")
    .option("--session <name>", "Resolve by session name")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .option("--all-hosts", "Fan out to all registered HTTP hosts")
    .option("--hosts <ids>", "Fan out to specific hosts (comma-separated)")
    .option("--json", "JSON output for agents (compact identity-recovery projection by default)")
    .option("--full", "Show the complete whoami payload (contextUsage, commands, runtimeContext, workspace, all sub-fields)")
    .option("--verbose", "Alias for --full")
    .option("--all-peers", "With output.compact on, list every peer in --json (today's compact output)")
    .addHelpText("after", `
By default rig whoami is COMPACT: identity (rig/pod/member/session/runtime),
peers (with sessionName for 'rig send'), edges, and the transcript path — the
boot + compaction-restore recovery essentials. Use --full / --verbose for the
complete payload (contextUsage, command examples, runtime token detail,
workspace block). The compact form omits the Context line; use 'rig context' or
'rig whoami --full' for usage.

With output.compact on, --json lists at most output.whoami_peers peers (default
8), edge peers first, then your pod; peersNote and peersOmitted say how many were
left out. --all-peers lists every one (today's compact output).`)
    .action(async (opts: WhoamiCliOptions) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly.
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDeps();
      const full = Boolean(opts.full || opts.verbose);

      if (opts.allHosts || opts.hosts) {
        await runFanOutWhoami(opts, deps);
        return;
      }

      if (opts.host) {
        await runCrossHostWhoami(opts.host, opts, deps);
        return;
      }

      const source = resolveIdentitySource(opts);
      if (!source) {
        printCommandError(process.env["TMUX_PANE"] && !tmuxNamesServer()
          ? "Cannot determine identity: TMUX_PANE is set without TMUX, so OpenRig can't tell which tmux server that pane is on, and couldn't confirm it's this command's own pane. Use --session or --node-id, or set OPENRIG_SESSION_NAME."
          : "Cannot determine identity. Run inside an OpenRig-managed session, or use --session or --node-id.", "identity_unknown", opts.json);
        return;
      }
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (status.state !== "running" || status.healthy === false) {
        // Another home's daemon at this home's address isn't asked: the partial identity says whose it is.
        const partial: Record<string, unknown> = { ...buildPartialWhoamiResult(source), ...(status.otherHome ? { otherHome: status.otherHome } : {}) };
        if (opts.json) {
          console.log(JSON.stringify(partial, null, 2));
          return;
        }
        const identity = partial.identity as Record<string, string | null>;
        if (status.otherHome) {
          const whose = statusGuardMessage(status);
          console.log(`${whose.fact} Topology and peer info unavailable.`);
          console.log(`  ${whose.action}`);
        } else console.log("daemon unreachable — topology and peer info unavailable.");
        console.log(`Node ID:    ${identity.nodeId ?? "—"}`);
        console.log(`Session:    ${identity.sessionName ?? "—"}`);
        console.log(`Resolved:   partial via ${String(partial.resolvedBy).replace(/_/g, " ")}`);
        return;
      }

      const client = deps.clientFactory(getDaemonUrl(status));
      const params = new URLSearchParams();
      if (source.nodeId) params.set("nodeId", source.nodeId);
      else params.set("sessionName", source.sessionName!);
      const targetRepo = readOpenRigEnv("OPENRIG_TARGET_REPO", "RIGGED_TARGET_REPO");
      if (targetRepo) params.set("targetRepo", targetRepo);
      // Compact by default (the every-boot recovery call); --full opts out so
      // the daemon also skips the contextUsage/runtimeContext compute.
      if (!full) params.set("compact", "1");

      const res = await client.get<Record<string, unknown>>(`/api/whoami?${params.toString()}`);
      const hint = res.status === 404 ? await identityRoutingHint(client) : undefined;

      if (opts.json) {
        if (full || res.status >= 400) {
          // Preserve the complete payload and original error; the routing hint is additive.
          console.log(JSON.stringify(hint ? { ...res.data, hint } : res.data, null, 2));
        } else {
          // Compact default: the identity-recovery ALLOWLIST projection; with output.compact on,
          // a bounded peer list unless --all-peers asks for every one.
          const bounded = !opts.allPeers && compactOutputEnabled()
            ? boundPeers(res.data, whoamiPeersBound(), allPeersCommand(opts))
            : undefined;
          console.log(JSON.stringify(projectCompactWhoami(res.data, bounded)));
        }
        if (res.status >= 400) process.exitCode = 1;
        return;
      }

      if (res.status === 404) {
        const error = (res.data as Record<string, unknown>)["error"] as string | undefined;
        console.error(error ?? "Session not found in any managed rig. Check: rig ps --nodes");
        if (hint) console.error(hint);
        process.exitCode = 1;
        return;
      }

      if (res.status === 409) {
        const error = (res.data as Record<string, unknown>)["error"] as string | undefined;
        console.error(error ?? "Session is ambiguous. Use --node-id instead.");
        process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        const error = (res.data as Record<string, unknown>)["error"] as string | undefined;
        console.error(error ?? `Whoami failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      // Human-readable output
      const data = res.data as unknown as WhoamiResult;
      const id = data.identity;
      // OPR.0.4.6.MH1 FR-4: the own-host name renders here when RENAMED;
      // unnamed (default "localhost") keeps today's output byte-identical.
      const ownHostName = readOwnHostName();
      if (ownHostName !== "localhost") {
        console.log(`Host:       ${ownHostName}`);
      }
      // Slice 14 §2c — THIS host's own identity, and where it came from. `host.name` above is a
      // DISPLAY name; the self-host id is what this daemon stamps into every outbound envelope and
      // what a remote registry must be able to resolve. They are different things, and conflating
      // them is the defect. A `generated` id means no remote can route a reply hint back here — say
      // so now, not when a cross-machine message fails.
      const selfIdentity = await fetchSelfHostIdentity(deps.lifecycleDeps, getDaemonUrl(status));
      if (selfIdentity) {
        const src = selfIdentity.selfHostIdSource;
        console.log(`Self host:  ${selfIdentity.selfHostId}${src ? ` (${src})` : ""}`);
      }
      console.log(`Rig:        ${id.rigName}`);
      console.log(`Logical ID: ${id.logicalId}`);
      console.log(`Pod:        ${(id.podNamespace ?? id.podId) ?? "—"} / ${id.memberId}`);
      console.log(`Session:    ${id.sessionName ?? "—"}`);
      if (id.senderAddress && id.senderAddress !== id.sessionName) console.log(`Sender:     ${id.senderAddress}`);
      console.log(`Runtime:    ${id.runtime}`);
      console.log(`Transport:  ${id.attachmentType === "external_cli" ? "external_cli (outbound only)" : id.attachmentType}`);
      if (id.networkBinding) {
        const net = id.networkBinding;
        console.log(`Network:    as ${net.hubSeat}${net.network ? ` on ${net.network}` : ""}${net.connection === null ? " (waiting for the hub's ids)" : ""} at ${net.hubUrl}. rig network peers lists whom you can ask; rig network request <peer> --id <request-id> --body-file <file> uses your own connection. Binding ${net.id} remains available for explicit selection.${net.instructions ? ` Your standing instructions for this network: rig queue show ${net.instructions}.` : ""}`);
      }
      console.log(`Resolved:   via ${data.resolvedBy.replace(/_/g, " ")}`);

      if (data.rosterState === "building") {
        console.log("");
        console.log("Team:       still being built by `rig up`: the peers and edges below are the ones created so far, and more may come. Run `rig whoami` again once it finishes.");
      }
      if (data.peers.length > 0) {
        console.log("");
        // OPR.99.0.6.1: name the contract on the header so peers cannot be
        // misread as the edge-subset or as host inventory. Keeps the literal
        // `Peers:` prefix (existing output greps key on it).
        console.log("Peers: (this rig's roster, excluding self — directional edges below; `rig ps --nodes` for inventory incl. self + live state)");
        for (const peer of data.peers) {
          console.log(`  ${peer.logicalId.padEnd(20)} ${(peer.sessionName ?? "—").padEnd(30)} ${peer.runtime}`);
        }
      }

      if (data.edges.outgoing.length > 0 || data.edges.incoming.length > 0) {
        console.log("");
        console.log("Edges:");
        for (const edge of data.edges.outgoing) {
          console.log(`  → ${edge.kind}  ${edge.to?.logicalId ?? "?"}`);
        }
        for (const edge of data.edges.incoming) {
          console.log(`  ← ${edge.kind}  ${edge.from?.logicalId ?? "?"}`);
        }
      }

      if (data.transcript.enabled && data.transcript.tailCommand) {
        console.log("");
        console.log(`Transcript: ${data.transcript.path ?? "enabled"}`);
        console.log(`  ${data.transcript.tailCommand}`);
      }

      // Context usage — OPR.0.4.0.27: shown only in --full (compact omits the
      // contextUsage payload entirely; use 'rig context' or 'rig whoami --full').
      if (full) {
        const ctx = data.contextUsage;
        if (ctx && ctx.availability === "known") {
          const compaction = typeof ctx.compactionUsedPercentage === "number" ? `; ${ctx.compactionUsedPercentage}% compaction (Claude)` : "";
          const usage = typeof ctx.usedPercentage === "number"
            ? `${ctx.usedPercentage}% used (${ctx.remainingPercentage}% remaining, ${ctx.contextWindowSize} window)`
            : "full window unknown";
          console.log(`Context:    ${usage}${compaction}`);
        } else {
          console.log("Context:    unknown");
        }
      }
    });

  return cmd;
}

async function runCrossHostWhoami(
  hostId: string,
  opts: WhoamiCliOptions,
  deps: WhoamiDeps,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const runner = deps.crossHostRun ?? runCrossHostCommand;

  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  if (host.transport === "http") {
    await runHttpWhoami(host as import("../host-registry.js").HttpHostEntry, opts, deps);
    return;
  }

  // SSH path: reconstruct argv.
  const argv: string[] = ["rig", "whoami"];
  if (opts.nodeId !== undefined) argv.push("--node-id", opts.nodeId);
  if (opts.session !== undefined) argv.push("--session", opts.session);
  if (opts.json) argv.push("--json");
  if (opts.allPeers) argv.push("--all-peers");
  if (opts.full || opts.verbose) argv.push("--full");

  const result = await runner(host, argv);

  if (opts.json) {
    if (result.ok) {
      // Verbatim remote stdout passthrough — the remote `rig whoami --json`
      // already produced the correct JSON envelope; we do NOT double-wrap.
      if (result.stdout) process.stdout.write(withOriginPeersCommand(result.stdout, host.id, opts));
      if (result.stderr) process.stderr.write(result.stderr);
      return;
    }
    emitCrossHostFailure(host.id, hostDisplayTarget(host), result, true);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (result.ok) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  emitCrossHostFailure(host.id, hostDisplayTarget(host), result, false);
}

async function runHttpWhoami(
  host: HttpHostEntry,
  opts: WhoamiCliOptions,
  deps: WhoamiDeps,
): Promise<void> {
  const bearerResult = hostRequestHeaders(host);
  if (!bearerResult.ok) {
    emitCrossHostError(host.id, bearerResult.failedStep, bearerResult.error, opts.json);
    process.exitCode = 1;
    return;
  }

  const { classifyHttpFailedStep: classifyStatus } = await import("../host-registry.js");
  // A4: stamp the origin triple on this remote read (fail-open to 2-part when unavailable).
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const client = remoteDaemonClient(deps.clientFactory, host.url, originSelfHostId);
  const headers = bearerResult.headers;
  const redirect = bearerResult.extra ? "manual" as const : undefined; // extra headers: never carried to another address

  try {
    const infoRes = await client.get<{ installRoot?: string }>("/api/info", { headers, redirect });
    const infoStep = classifyStatus(infoRes.status);
    if (infoStep !== "none") {
      emitCrossHostError(host.id, infoStep, `Remote /api/info returned HTTP ${infoRes.status}`, opts.json);
      process.exitCode = 1;
      return;
    }

    const psRes = await client.get<Array<{ rigId: string; name: string }>>("/api/ps", { headers, redirect });
    const psStep = classifyStatus(psRes.status);
    if (psStep !== "none") {
      emitCrossHostError(host.id, psStep, `Remote /api/ps returned HTTP ${psRes.status}`, opts.json);
      process.exitCode = 1;
      return;
    }

    const identity = {
      host: host.id,
      url: host.url,
      installRoot: infoRes.data?.installRoot ?? "unknown",
      rigs: Array.isArray(psRes.data) ? psRes.data.map((r) => ({ id: r.rigId, name: r.name })) : [],
    };

    if (opts.json) {
      console.log(JSON.stringify(identity));
    } else {
      console.log(`Host:     ${identity.host} (${identity.url})`);
      console.log(`Install:  ${identity.installRoot}`);
      console.log(`Rigs:     ${identity.rigs.length > 0 ? identity.rigs.map((r) => r.name).join(", ") : "(none)"}`);
    }
  } catch (err) {
    const failedStep = classifyHttpError(err);
    emitCrossHostError(host.id, failedStep, (err as Error).message, opts.json);
    process.exitCode = 1;
  }
}

async function runFanOutWhoami(opts: WhoamiCliOptions, deps: WhoamiDeps): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    console.error(`Error: ${registry.error}`);
    process.exitCode = 1;
    return;
  }

  const allHosts = selectableHostEntries(registry.registry);
  let targetIds: string[];
  if (opts.hosts) {
    targetIds = opts.hosts.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = targetIds.filter((id) => !allHosts.some((h) => h.id === id));
    if (unknown.length > 0) {
      console.error(`Error: unknown host ids: ${unknown.join(", ")}`);
      process.exitCode = 1;
      return;
    }
  } else {
    targetIds = allHosts.filter((h) => h.transport === "http" || h.transport === "reverse").map((h) => h.id);
  }

  interface HostIdentityResult {
    host: string;
    ok: boolean;
    failedStep: string;
    identity?: { url: string; installRoot: string; rigs: Array<{ id: string; name: string }> };
    error?: string;
  }

  // A4: resolve the origin triple ONCE (THIS host's id, identical for every fan-out leg), then stamp
  // it on each remote client — fail-open to 2-part when the local selfHostId is unavailable.
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const results: HostIdentityResult[] = await Promise.all(
    targetIds.map(async (id): Promise<HostIdentityResult> => {
      const host = allHosts.find((h) => h.id === id);
      if (!host) return { host: id, ok: false, failedStep: "remote-daemon-unreachable", error: `unknown host ${id}` };
      if (host.transport !== "http" && host.transport !== "reverse") {
        return { host: id, ok: false, failedStep: "remote-command-failed", error: `host ${id} uses transport ${host.transport}; whoami fan-out requires http` };
      }
      let httpHost: HttpHostEntry;
      try {
        httpHost = host.transport === "reverse" ? reverseViaLocalDaemon(host) : host;
      } catch (err) {
        return { host: id, ok: false, failedStep: classifyHttpError(err), error: (err as Error).message };
      }
      const bearerResult = hostRequestHeaders(httpHost);
      if (!bearerResult.ok) {
        return { host: id, ok: false, failedStep: bearerResult.failedStep, error: bearerResult.error };
      }
      const client = remoteDaemonClient(deps.clientFactory, httpHost.url, originSelfHostId);
      const headers = bearerResult.headers;
      const redirect = bearerResult.extra ? "manual" as const : undefined; // extra headers: never carried to another address
      try {
        const { classifyHttpFailedStep: classifyStatus } = await import("../host-registry.js");
        const infoRes = await client.get<{ installRoot?: string }>("/api/info", { headers, redirect });
        if (classifyStatus(infoRes.status) !== "none") {
          return { host: id, ok: false, failedStep: classifyStatus(infoRes.status), error: `HTTP ${infoRes.status}` };
        }
        const psRes = await client.get<Array<{ rigId: string; name: string }>>("/api/ps", { headers, redirect });
        if (classifyStatus(psRes.status) !== "none") {
          return { host: id, ok: false, failedStep: classifyStatus(psRes.status), error: `HTTP ${psRes.status}` };
        }
        return {
          host: id,
          ok: true,
          failedStep: "none",
          identity: {
            url: httpHost.url,
            installRoot: infoRes.data?.installRoot ?? "unknown",
            rigs: Array.isArray(psRes.data) ? psRes.data.map((r) => ({ id: r.rigId, name: r.name })) : [],
          },
        };
      } catch (err) {
        return { host: id, ok: false, failedStep: classifyHttpError(err), error: (err as Error).message };
      }
    }),
  );

  const hasFailure = results.some((r) => !r.ok);

  if (opts.json) {
    console.log(JSON.stringify({ hosts: results }));
  } else {
    for (const r of results) {
      if (r.ok && r.identity) {
        console.log(`\n[host=${r.host}] ${r.identity.url}`);
        console.log(`  Install: ${r.identity.installRoot}`);
        console.log(`  Rigs:    ${r.identity.rigs.length > 0 ? r.identity.rigs.map((g) => g.name).join(", ") : "(none)"}`);
      } else {
        console.log(`\n[host=${r.host}] FAILED (${r.failedStep}): ${r.error}`);
      }
    }
  }

  if (hasFailure) process.exitCode = 3;
}

/** The exact command that lists every peer, for the same identity this call resolved. From the origin of an SSH
 *  `--host` call it also names that host, and the identity the remote resolved when none was asked for. */
function allPeersCommand(opts: WhoamiCliOptions, origin?: { hostId: string; resolvedNodeId?: string }): string {
  const parts = ["rig", "whoami", "--json", "--all-peers"];
  if (origin) parts.push("--host", shellQuote(origin.hostId));
  if (opts.nodeId) parts.push("--node-id", shellQuote(opts.nodeId));
  else if (opts.session) parts.push("--session", shellQuote(opts.session));
  else if (origin?.resolvedNodeId) parts.push("--node-id", shellQuote(origin.resolvedNodeId));
  return parts.join(" ");
}

/**
 * Slice 15 (OPR.0.7.0.15) P5 over SSH `--host`: the remote bounds its peer list, and its note names the full-list
 * command as run there. Copied at the origin, that command would query this host instead, so here it gains the
 * host (and the identity the remote resolved, when none was asked for). Only that exact command, inside the
 * top-level `peersNote` value itself, is replaced: the note must appear once, serialized exactly as JSON.stringify
 * writes it, and the result must parse to the same object with only that note changed. Anything else (unbounded,
 * older, malformed, differently encoded or ambiguous output, or a note in another form) passes through byte for
 * byte.
 */
export function withOriginPeersCommand(stdout: string, hostId: string, opts: WhoamiCliOptions): string {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return stdout; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return stdout;
  const body = parsed as Record<string, unknown>;
  const note = body["peersNote"];
  if (typeof body["peersOmitted"] !== "number" || body["peersOmitted"] <= 0 || typeof note !== "string") return stdout;
  const remote = `all: ${allPeersCommand(opts)};`;
  if (note.split(remote).length !== 2) return stdout;
  const resolved = ((body["identity"] ?? {}) as Record<string, unknown>)["nodeId"];
  const origin = `all: ${allPeersCommand(opts, { hostId, resolvedNodeId: typeof resolved === "string" && resolved ? resolved : undefined })};`;
  const serialized = JSON.stringify(note);
  const hits = [...stdout.matchAll(new RegExp(`"peersNote"\\s*:\\s*${serialized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"))];
  if (hits.length !== 1) return stdout;
  const hit = hits[0]!;
  const rewrittenNote = note.replace(remote, () => origin);
  const out = stdout.slice(0, hit.index) + hit[0].replace(serialized, () => JSON.stringify(rewrittenNote)) + stdout.slice(hit.index + hit[0].length);
  try {
    return isDeepStrictEqual(JSON.parse(out), { ...body, peersNote: rewrittenNote }) ? out : stdout;
  } catch {
    return stdout;
  }
}
