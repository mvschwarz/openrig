// OPR.0.4.4.13 — the host-registry verbs (add / list / doctor — arch
// R13-2a originally: no edit/remove/tunnel/bootstrap verbs; hand-editing
// hosts.yaml remains the path for exotica; the bootstrap ships as script +
// runbook). OPR.0.4.6.MH1 FR-1 extends the family with `select` — the
// persisted host-selection pointer (kubectl current-context shape). The
// pointer lives in the config twins as `host.selected`; this verb is a
// THIN CLIENT of the daemon config write (one write path for CLI+UI
// convergence, arch ruling); reads resolve from the local ConfigStore
// (env > file > default — zero new daemon lookups on read paths).
// Issue #2128 (maintainer-approved boundary) extends the family again with
// `edit` and `remove`: the SAME parity-pinned writer contract as add — id
// and transport stay fixed on an edit, unknown fields fail loud, empty
// string clears an optional field, and remove deletes only the registry
// entry (no credential files, no learned identity, no selection change).
// When the selected host is edited or removed, the selection outcome is
// shown plainly — never a silent switch.
//
// Secret hygiene (FR-1): every render carries bearer POINTERS (env var /
// file NAMES) only — no code path in this file resolves a bearer value
// for display.

import { Command } from "commander";
import { printCommandError } from "../cli-error.js";
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { hostname as osHostname, userInfo } from "node:os";
import { connect } from "node:net";
import { getOpenRigHome, normalizeOpenRigUrl, readOpenRigUrl } from "../openrig-compat.js";
import { addHostEntry, allRegistryEntries, selectableHostEntries, updateHostEntry, removeHostEntry, removePairingTokenFile, recordPairingTokenFile, undoPairingTokenFile, defaultHostRegistryPath, loadHostRegistry, validateHostRegistry, hostDisplayTarget, resolveHost, resolveRemoteBearer, hostRequestHeaders, isPullReceiverEntry, isReverseEntry, type HostEntry, type HttpHostEntry, type RegistryEntry, type ReverseHostEntry } from "../host-registry.js";
import { headersFileOpenToOthers, readHostHeaders, redirectNotFollowed } from "@openrig/daemon/host-headers";
import { runCrossHostCommand, type CrossHostResult } from "../cross-host-executor.js";
import { recordHostObservation, loadHostBindings, describeBindingConflict, defaultHostBindingsPath, type HostObservationOutcome } from "../host-bindings.js";
import { DaemonClient, RemoteOutcomeUnconfirmedError, homeDaemonUrl, operatorAuthHeaders, unconfirmedAnswer } from "../client.js";
import { readOwnHostName, readSelectedHost } from "../host-selection.js";
import { parseFeedHostSubscriptionKey } from "../config-store.js";

/** rig host dial-home turned away by Cloudflare's own refusal in front of the home (lastLink.blocked): who can let this computer through. */
export function dialBlockedWords(home: string | undefined): string {
  const h = home || "the home machine", H = home || "The home machine";   // an address keeps its own case
  return `${H} turned this computer away before OpenRig could answer: the web protection in front of it blocked the connection, which can happen from some data-center addresses. Nothing on this computer is wrong. If ${h} is a Hosted machine, ask support at https://app.openrig.ai/account#help and we'll let this computer through. If it's a server you run, allow this computer in its web protection. If someone else runs it, ask them to allow this computer, or try from another network. Nothing reached ${h}, so this link command is still unused: run it again while it's under 10 minutes old.`;
}

// ---------------------------------------------------------------------------
// rig host pair — the approval wait is BOUNDED.
// ---------------------------------------------------------------------------

/** The largest poll deadline honored: the 32-bit signed millisecond cap that
 *  Node timers and `rig ask --wake-timeout` already use (2_147_483_647 ms,
 *  ~24.8 days). Node runs a delay above it after 1 ms, and an `Infinity`
 *  deadline would make the retry loop in `pair` never exit. */
export const MAX_PAIR_TIMEOUT_MS = 2_147_483_647;

/** Resolve `--timeout <seconds>` to a bounded millisecond offset. Preserves
 *  today's accepted values — a blank value or `0` keeps the 600 s default, a
 *  negative value keeps the 1 s floor — and clamps a non-finite or
 *  millisecond-overflowing value to `MAX_PAIR_TIMEOUT_MS`, so the wait can
 *  never be infinite. */
export function resolvePairTimeoutMs(raw: string | undefined): number {
  const seconds = Number(raw ?? "600") || 600;
  return Math.min(Math.max(1, seconds) * 1000, MAX_PAIR_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// rig host doctor — stepwise, honest, three-valued (FR-1 + FR-2).
// ---------------------------------------------------------------------------

/** "warn": said, never a failure (it doesn't set the exit code). */
export type CheckStatus = "pass" | "fail" | "unknown" | "warn";

export interface CheckRow {
  step: string;
  status: CheckStatus;
  detail: string;
  /** Actionable next step; REQUIRED for fail, encouraged for unknown. */
  fix?: string;
}

export interface DoctorDeps {
  run: (host: HostEntry, argv: readonly string[]) => Promise<CrossHostResult>;
  /** `redirect: "manual"` returns a 3xx as its status, not followed (a host with extra headers). */
  httpGet: (url: string, headers?: Record<string, string>, redirect?: "manual") => Promise<{ status: number; body: string }>;
  /** OPR.0.4.6.MH1 FR-6: bounded JSON POST for the pair handshake.
   *  Optional so existing DoctorDeps fixtures keep compiling; the pair
   *  verb falls back to plain fetch when absent. */
  httpPost?: (url: string, body: unknown, headers?: Record<string, string>, redirect?: "manual") => Promise<{ status: number; body: string }>;
  /** TCP connect probe: "open" (connected) | "closed" (refused/filtered/timeout) | "unknown" (probe itself failed). */
  tcpProbe: (target: string, port: number, timeoutMs: number) => Promise<"open" | "closed" | "unknown">;
  /** Slice 14 Source-1: record an observed `/healthz` selfHostId for a registry alias in the learned
   *  sidecar (TOFU + loud-conflict). Optional so existing fixtures keep compiling AND unit runs never
   *  write the real sidecar — absent means learning is skipped, which is the fail-open contract. */
  learnHostBinding?: (alias: string, observedHostId: string, observedUrl: string) => HostObservationOutcome;
  /** The registry entry a reply addressed `@<hostId>` resolves to, by the lookup `rig send` makes.
   *  Optional like the learner: absent means doctor makes no claim about where replies go. */
  replyRoute?: (hostId: string) => HostEntry | null;
  /** The self-id learned for a registry alias, if any. */
  learnedHostId?: (alias: string) => string | null;
  /** #4345: how many rows this host still has staged for a pull receiver, null when that can't be read. `host edit` counts
   *  them when an edit ends pull delivery. Optional like the others: absent reads this home's own daemon. */
  stagedRowsFor?: (receiver: string) => Promise<number | null>;
}

/** #4345: the rows still awaiting a pull by `receiver` on this host, from this home's own daemon (never another
 *  instance's). Null when the daemon can't be read: the caller says so and goes on. The listing is read unfiltered: once
 *  an edit ends pull delivery, a listing `--for` that entry answers pull_receiver_unknown. */
const PAGE_LIMIT = 1000;

/** dial-home's word when OpenRig here checks an operator token and the terminal didn't present the one it started with. */
const DIAL_HOME_TERMINAL_TOKEN = "OpenRig on this machine checks an operator token (OPENRIG_AUTH_BEARER_TOKEN), and this terminal didn't present "
  + "the one OpenRig started with. Run the link command from a terminal that has it (export OPENRIG_AUTH_BEARER_TOKEN=<that token>), or add "
  + "--bearer <that token>. Approving the link's code here (rig host approve) needs it too.";
export async function stagedRowsFromDaemon(receiver: string, client?: Pick<DaemonClient, "isLocalInstance" | "get">): Promise<number | null> {
  try {
    // Built here, so a config the client can't read leaves the count unknown, not the applied edit unreported.
    client ??= new DaemonClient();
    if (!(await client.isLocalInstance())) return null;
    let count = 0;
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const params = new URLSearchParams({ state: "awaiting-pull", limit: String(PAGE_LIMIT) });
      if (after) params.set("after", after);
      const res = await client.get<{ items?: Array<{ receiver?: string }>; nextAfter?: string | null }>(`/api/queue/pull/staged?${params.toString()}`);
      if (res.status !== 200 || !Array.isArray(res.data?.items)) return null;
      // A row or cursor this can't read leaves the count unknown: a partial total would pass for a complete one, and so would a
      // full page that names no cursor (the listing always names the last item of a page at its limit), or an empty one.
      if (res.data.items.some((i) => !i || typeof i !== "object" || typeof i.receiver !== "string")) return null;
      count += res.data.items.filter((i) => i.receiver === receiver).length;
      const next = res.data.nextAfter;
      // The daemon trims the cursor it is given, so one that is blank after trimming reads the first page again.
      if (typeof next === "string" ? next.trim() === "" : next !== null && next !== undefined) return null;
      if (next === null || next === undefined) return res.data.items.length >= PAGE_LIMIT ? null : count;
      after = next.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/** Where `rig send` takes a target ending `@<hostId>`: registry id, then a declared hostId, then the
 *  first hosts.yaml entry with that learned binding (cross-host-target.ts). Null when none matches. */
export function replyRouteFromDisk(hostId: string): HostEntry | null {
  const loaded = loadHostRegistry();
  if (!loaded.ok) return null;
  const resolved = resolveHost(loaded.registry, hostId, loadHostBindings().bindings);
  return resolved.ok ? resolved.host : null;
}

const REPLY_ROUTE_ORDER = "rig send resolves it by registry id, then a declared hostId, then the first hosts.yaml entry that learned it";

/** A reachable entry whose self-id another entry answers for. Unknown, not fail: doctor can't tell
 *  from here whether that other entry still reaches the machine. */
function replyRouteElsewhereRow(host: HostEntry, hostId: string, winner: HostEntry): CheckRow {
  return {
    step: "reply-route",
    status: "unknown",
    detail: `replies addressed @${hostId} go to '${winner.id}', not '${host.id}' (${REPLY_ROUTE_ORDER})`,
    fix: `run rig host doctor ${winner.id}; if it no longer reaches this machine, delete its entry from ${defaultHostRegistryPath()} (and its line in ${defaultHostBindingsPath()}, if any)`,
  };
}

/** An unreachable entry that replies still resolve to: the failure a stale entry causes, named on
 *  the entry itself. Null when the entry has no self-id or another entry answers for it. */
function replyRouteThroughDeadEntryRow(host: HostEntry, deps: DoctorDeps): CheckRow | null {
  const hostId = host.hostId ?? deps.learnedHostId?.(host.id) ?? null;
  if (!hostId || deps.replyRoute?.(hostId)?.id !== host.id) return null;
  return {
    step: "reply-route",
    status: "fail",
    detail: `replies addressed @${hostId} resolve to '${host.id}', so they fail while it is unreachable`,
    fix: `if another entry reaches this machine, delete '${host.id}' from ${defaultHostRegistryPath()} (and its line in ${defaultHostBindingsPath()}, if any), then run rig host doctor on that entry; otherwise restore this entry's connectivity`,
  };
}

function nestedBoolean(obj: unknown, path: readonly string[]): boolean | undefined {
  let cur: unknown = obj;
  for (const part of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "boolean" ? cur : undefined;
}

function tailscaleRunSshFromPrefs(text: string): boolean | undefined {
  if (!text.trim().startsWith("{")) return undefined;
  const parsed = JSON.parse(text) as unknown;
  return nestedBoolean(parsed, ["RunSSH"])
    ?? nestedBoolean(parsed, ["Prefs", "RunSSH"])
    ?? nestedBoolean(parsed, ["CurrentProfile", "RunSSH"]);
}

function defaultDoctorDeps(): DoctorDeps {
  return {
    run: (host, argv) => runCrossHostCommand(host, argv),
    httpGet: async (url, headers, redirect) => {
      const res = await fetch(url, { headers, ...(redirect ? { redirect } : {}), signal: AbortSignal.timeout(10_000) });
      const body = await res.text();
      // A 202 unconfirmed (a relay whose channel dropped in flight) is no answer: thrown like the remote client's, never a pass.
      if (res.status === 202) {
        let parsed: unknown = null; try { parsed = JSON.parse(body); } catch { /* not JSON */ }
        if (unconfirmedAnswer(res.status, parsed)) throw new RemoteOutcomeUnconfirmedError(parsed);
      }
      return { status: res.status, body };
    },
    httpPost: async (url, body, headers, redirect) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { ...(headers ?? {}), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(redirect ? { redirect } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      return { status: res.status, body: await res.text() };
    },
    tcpProbe: (target, port, timeoutMs) =>
      new Promise((resolve) => {
        const sock = connect({ host: target, port, timeout: timeoutMs });
        sock.on("connect", () => { sock.destroy(); resolve("open"); });
        sock.on("timeout", () => { sock.destroy(); resolve("closed"); });
        sock.on("error", () => { sock.destroy(); resolve("closed"); });
      }),
    learnHostBinding: (alias, observedHostId, observedUrl) => recordHostObservation({ alias, observedHostId, observedUrl }),
    replyRoute: replyRouteFromDisk,
    learnedHostId: (alias) => loadHostBindings().bindings[alias]?.hostId ?? null,
  };
}

/** FR-1 doctor legs — each failing step maps to a DISTINCT actionable error:
 *  "SSH works but daemon is down" ≠ "daemon works but registry is wrong" ≠
 *  "remote rig binary missing/old". */
/** OPR.0.4.6.MH1 FR-3 — the coarse ls status word: a BOUNDED tcp dial
 *  against an HTTP host's URL host:port; passive SSH entries report
 *  `unknown` without running `ssh` or opening a raw TCP socket (explicit SSH
 *  verification lives in `rig host doctor`). Coarse by
 *  design (the kubectl STATUS / docker context ls precedent): reachable |
 *  unreachable | unknown — never a hang (hard timeout), never a guess (dial
 *  failure = unreachable, probe error/unparseable endpoint = unknown). */
export async function probeHostStatus(
  host: HostEntry,
  tcpProbe: DoctorDeps["tcpProbe"],
  timeoutMs = 1500,
): Promise<"reachable" | "unreachable" | "unknown"> {
  try {
    if (host.transport === "ssh") {
      return "unknown";
    }
    const u = new URL(host.url);
    const target = u.hostname.replace(/^\[|\]$/g, "");
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    const r = await tcpProbe(target, port, timeoutMs);
    return r === "open" ? "reachable" : r === "closed" ? "unreachable" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function doctorLegs(host: HostEntry, deps: DoctorDeps): Promise<CheckRow[]> {
  const rows: CheckRow[] = [];

  if (host.transport === "ssh") {
    const reach = await deps.run(host, ["true"]);
    if (!reach.ok && (reach.failedStep === "ssh-unreachable" || reach.failedStep === "permission-gate")) {
      rows.push({
        step: "transport-reachability",
        status: "fail",
        detail: `ssh to ${host.target} failed (${reach.failedStep}): ${reach.sshStderr.trim()}`,
        fix: reach.failedStep === "permission-gate"
          ? "SSH auth/permission gate — check the key, agent, and remote authorized_keys"
          : "verify the ssh target/alias, tailnet connectivity, and that sshd is running",
      });
      const routeRow = reach.failedStep === "ssh-unreachable" ? replyRouteThroughDeadEntryRow(host, deps) : null;
      if (routeRow) rows.push(routeRow);
      return rows; // later legs are meaningless without the shell
    }
    rows.push({ step: "transport-reachability", status: "pass", detail: `ssh to ${host.target} ok` });

    const version = await deps.run(host, ["rig", "--version"]);
    if (!version.ok) {
      rows.push({
        step: "remote-rig-binary",
        status: "fail",
        detail: "reached the remote shell, but `rig --version` failed — remote rig binary missing or broken",
        fix: "install the published artifact on the host: npm install -g @openrig/cli (see the product-factory runbook)",
      });
      return rows;
    }
    rows.push({ step: "remote-rig-binary", status: "pass", detail: `remote rig ${version.stdout.trim() || "(version unreadable)"}` });

    const daemon = await deps.run(host, ["rig", "daemon", "status"]);
    const daemonUp = daemon.ok && /^Daemon running\b/im.test(daemon.stdout)
      && !/\bUNHEALTHY\b/i.test(daemon.stdout);
    if (daemonUp) {
      rows.push({ step: "remote-daemon-health", status: "pass", detail: "remote daemon reports running" });
    } else if (!daemon.ok || /\bUNVERIFIED\b/i.test(daemon.stdout)) {
      rows.push({
        step: "remote-daemon-health",
        status: "unknown",
        detail: "remote daemon status could not confirm health; SSH reachability alone cannot determine daemon health",
        fix: "on the host: verify with `rig daemon status` and an actual daemon-backed operation such as `rig ps --json`",
      });
      return rows;
    } else if (/\bUNHEALTHY\b/i.test(daemon.stdout)) {
      rows.push({
        step: "remote-daemon-health",
        status: "fail",
        detail: "remote daemon reports a present process but unhealthy control plane",
        fix: "on the host: inspect `rig daemon status` and /healthz; follow the reported recovery guidance",
      });
      return rows;
    } else {
      rows.push({
          step: "remote-daemon-health",
          status: "fail",
          detail: "SSH works and rig is installed, but the remote daemon is not running",
          fix: "on the host: rig daemon start (then re-run doctor)",
      });
    }
    if (!daemonUp) return rows;

    const whoami = await deps.run(host, ["rig", "ps", "--json", "--limit", "5"]);
    let identityOk = false;
    if (whoami.ok) {
      try { identityOk = typeof JSON.parse(whoami.stdout) === "object"; } catch { identityOk = false; }
    }
    rows.push(identityOk
      ? { step: "remote-identity", status: "pass", detail: "remote daemon identity/list resolves (rig ps --json parses)" }
      : {
          step: "remote-identity",
          status: "fail",
          detail: "daemon is up but remote identity/list did not resolve",
          fix: "on the host: check `rig ps --json` directly; the daemon API may be unhealthy even though status says running",
        });
    return rows;
  }

  // http transport
  const bearer = resolveRemoteBearer(host as HttpHostEntry);
  if (!bearer.ok) {
    rows.push({ step: "transport-reachability", status: "fail", detail: bearer.error, fix: "set the bearer env var / file the registry entry points at (pointer names: rig host list)" });
    return rows;
  }
  const sent = hostRequestHeaders(host as HttpHostEntry);
  const headersFile = (host as HttpHostEntry).headers_file;
  if (!sent.ok) {
    rows.push({ step: "headers-file", status: "fail", detail: sent.error, fix: `make ${headersFile} hold one Name: value line per header, readable by this user` });
    return rows;
  }
  // The file holds credentials; a mode other users can read is said, never refused.
  if (headersFile && headersFileOpenToOthers(headersFile)) {
    rows.push({ step: "headers-file", status: "warn", detail: `${headersFile} can be read by other users of this machine`, fix: `chmod 600 ${headersFile}` });
  }
  const redirect = sent.extra ? "manual" as const : undefined;
  try {
    const health = await deps.httpGet(`${(host as HttpHostEntry).url}/healthz`, sent.headers, redirect);
    if (redirect && health.status >= 300 && health.status < 400) {
      rows.push({ step: "transport-reachability", status: "fail", detail: `healthz ${redirectNotFollowed(health.status)}`, fix: "the host's extra headers weren't accepted where they were sent (an access gateway redirects to its login page) — check the headers file's values" });
      return rows;
    }
    if (health.status === 401 || health.status === 403) {
      rows.push(bearer.token
        ? { step: "transport-reachability", status: "fail", detail: `daemon reachable but rejected the bearer (HTTP ${health.status})`, fix: "registry is reachable but the token is wrong — rotate/set the bearer the entry points at" }
        : { step: "transport-reachability", status: "fail", detail: `daemon reachable but requires Authorization (HTTP ${health.status}); this host entry is anonymous (no bearer configured)`, fix: "the remote daemon enforces a bearer — add a bearer_env or bearer_file pointer to this host's entry in ~/.openrig/hosts.yaml, then set that env var / file" });
      return rows;
    }
    if (health.status < 200 || health.status >= 300) {
      rows.push({ step: "transport-reachability", status: "fail", detail: `healthz returned HTTP ${health.status}`, fix: "the daemon answered abnormally — check remote daemon logs" });
      return rows;
    }
    rows.push({ step: "transport-reachability", status: "pass", detail: `healthz ok at ${(host as HttpHostEntry).url}` });
    rows.push({ step: "remote-daemon-health", status: "pass", detail: "healthz IS the daemon health check on http transport" });
    // Slice 14 Source-1: the healthz body we ALREADY hold carries the peer's selfHostId — record it
    // in the learned sidecar (TOFU first contact; a contradiction surfaces loudly and never
    // overwrites). Exact correlation: we asked THIS entry's URL, so the id is this entry's.
    // Absence (no learner wired, body unparseable, no selfHostId in an older daemon) is fail-open: no row.
    if (deps.learnHostBinding) {
      try {
        const parsed = JSON.parse(health.body) as { selfHostId?: unknown };
        if (typeof parsed.selfHostId === "string" && parsed.selfHostId.length > 0) {
          const obs = deps.learnHostBinding(host.id, parsed.selfHostId, (host as HttpHostEntry).url);
          if (obs.outcome === "conflict") {
            rows.push({
              step: "host-identity-binding",
              status: "fail",
              detail: describeBindingConflict(host.id, obs.binding),
              fix: `if the re-key is legitimate, delete the '${host.id}' entry in ${defaultHostBindingsPath()} and re-run doctor to re-learn`,
            });
          } else {
            // Ask the route rig send takes rather than assume it: an entry listed earlier in
            // hosts.yaml with the same identity keeps the replies, even when it no longer answers.
            const id = obs.binding.hostId;
            const winner = deps.replyRoute?.(id) ?? null;
            const routedHere = winner?.id === host.id;
            rows.push({
              step: "host-identity-binding",
              status: "pass",
              detail: obs.outcome === "bound"
                ? `learned host identity '${id}' (first contact)${routedHere ? ` — reply hints ending @${id} now resolve to '${host.id}'` : ""}`
                : `host identity '${id}' confirmed`,
            });
            if (winner && !routedHere) rows.push(replyRouteElsewhereRow(host, id, winner));
          }
        }
      } catch {
        // body not JSON — an older or non-daemon endpoint; learning is skipped, nothing breaks.
      }
    }
  } catch (err) {
    rows.push({ step: "transport-reachability", status: "fail", detail: `daemon unreachable at ${(host as HttpHostEntry).url}: ${(err as Error).message}`, fix: "check tailnet connectivity and that the remote daemon is running (rig daemon start on the host)" });
    const routeRow = replyRouteThroughDeadEntryRow(host, deps);
    if (routeRow) rows.push(routeRow);
    return rows;
  }
  rows.push({
    step: "remote-rig-binary",
    status: "unknown",
    detail: "not determinable over http transport (no shell)",
    fix: "verify via an ssh-transport entry for this host, or on the host directly: rig --version",
  });
  try {
    const ps = await deps.httpGet(`${(host as HttpHostEntry).url}/api/ps`, sent.headers, redirect);
    rows.push(ps.status >= 200 && ps.status < 300
      ? { step: "remote-identity", status: "pass", detail: bearer.token ? "authenticated daemon API answers (/api/ps)" : "daemon API answers (/api/ps; anonymous — no bearer configured)" }
      : { step: "remote-identity", status: "fail", detail: `/api/ps returned HTTP ${ps.status}`, fix: "daemon healthz is up but the API is unhealthy — check remote daemon logs" });
  } catch (err) {
    rows.push({ step: "remote-identity", status: "fail", detail: `/api/ps unreachable: ${(err as Error).message}`, fix: "check remote daemon logs" });
  }
  return rows;
}

/** FR-2 — THE one built-in posture profile (arch R13-2b: a named constant
 *  table, no framework). Every item is three-valued; UNKNOWN is never
 *  smoothed to pass, and every non-pass carries its fix. */
export const POSTURE_PROFILE_ID = "product-factory-vps";

export async function postureCheck(
  host: HostEntry,
  deps: DoctorDeps,
  opts: { publicAddr?: string } = {},
): Promise<CheckRow[]> {
  if (host.transport !== "ssh") {
    // Posture needs a shell. Report every item unknown — honestly.
    return POSTURE_ITEM_IDS.map((id) => ({
      step: id,
      status: "unknown" as const,
      detail: "posture checks need shell access; this host is registered with http transport",
      fix: "register an ssh-transport entry for this host (or run the checks on the host per the runbook)",
    }));
  }

  const rows: CheckRow[] = [];
  const sh = async (cmd: string) => deps.run(host, ["sh", "-c", cmd]);

  // 1. non-root openrig user
  const idOut = await sh("id -u openrig 2>/dev/null");
  if (idOut.ok && idOut.stdout.trim() !== "") {
    rows.push(idOut.stdout.trim() === "0"
      ? { step: "nonroot-openrig-user", status: "fail", detail: "user 'openrig' resolves to uid 0", fix: "create a non-root openrig user per the runbook" }
      : { step: "nonroot-openrig-user", status: "pass", detail: `user 'openrig' uid ${idOut.stdout.trim()}` });
  } else {
    rows.push({ step: "nonroot-openrig-user", status: "fail", detail: "user 'openrig' does not exist", fix: "adduser openrig + key-only SSH per the runbook" });
  }

  // 2+3. sshd effective config (root SSH off, password auth off)
  const sshd = await sh("sudo -n sshd -T 2>/dev/null || sshd -T 2>/dev/null || true");
  const sshdOut = sshd.ok ? sshd.stdout.toLowerCase() : "";
  const sshdItem = (step: string, key: string, want: string): CheckRow => {
    if (!sshdOut.includes(key)) {
      return { step, status: "unknown", detail: "effective sshd config not readable from this vantage (sshd -T needs root)", fix: "on the host: sudo sshd -T | grep " + key };
    }
    return sshdOut.includes(`${key} ${want}`)
      ? { step, status: "pass", detail: `${key} ${want}` }
      : { step, status: "fail", detail: `sshd -T reports ${key} != ${want}`, fix: `set ${key} ${want} in /etc/ssh/sshd_config.d/99-openrig-hardening.conf and reload sshd` };
  };
  rows.push(sshdItem("root-ssh-disabled", "permitrootlogin", "no"));
  rows.push(sshdItem("key-only-ssh", "passwordauthentication", "no"));

  // 4+5. UFW default-deny + tailnet ingress
  const ufw = await sh("sudo -n ufw status verbose 2>/dev/null || true");
  const ufwOut = ufw.ok ? ufw.stdout.toLowerCase() : "";
  if (ufwOut.trim() === "") {
    const unknownUfw = (step: string): CheckRow => ({ step, status: "unknown", detail: "ufw status not readable from this vantage (needs sudo)", fix: "on the host: sudo ufw status verbose" });
    rows.push(unknownUfw("ufw-default-deny-incoming"));
    rows.push(unknownUfw("tailnet-ingress-allowed"));
  } else {
    rows.push(/default:\s*deny\s*\(incoming/.test(ufwOut)
      ? { step: "ufw-default-deny-incoming", status: "pass", detail: "ufw default deny (incoming)" }
      : { step: "ufw-default-deny-incoming", status: "fail", detail: "ufw incoming default is not deny", fix: "sudo ufw default deny incoming" });
    // R2-B1: mentioning tailscale0 is NOT enough — a DENY on tailscale0
    // must never pass. Pass requires an ALLOW IN rule on the interface.
    const tailnetAllowIn = ufwOut.split("\n").some((line) => line.includes("tailscale0") && /allow\s+in/.test(line));
    if (tailnetAllowIn) {
      rows.push({ step: "tailnet-ingress-allowed", status: "pass", detail: "ufw has an ALLOW IN rule on tailscale0" });
    } else if (ufwOut.includes("tailscale0")) {
      rows.push({ step: "tailnet-ingress-allowed", status: "fail", detail: "tailscale0 appears in ufw rules but with no ALLOW IN rule (deny/other only)", fix: "sudo ufw allow in on tailscale0" });
    } else {
      rows.push({ step: "tailnet-ingress-allowed", status: "fail", detail: "no tailscale0 allow rule found", fix: "sudo ufw allow in on tailscale0" });
    }
  }

  // 6. tailscale flags (no subnet routes / exit node / ts-SSH)
  const ts = await sh("tailscale status --json 2>/dev/null || true");
  const prefs = await sh("tailscale debug prefs --json 2>/dev/null || true");
  let routes: number | undefined;
  let exitNode: boolean | undefined;
  let runSsh: boolean | undefined;
  const unknownReasons: string[] = [];
  try {
    if (ts.ok && ts.stdout.trim().startsWith("{")) {
      const parsed = JSON.parse(ts.stdout) as { Self?: { PrimaryRoutes?: unknown[]; ExitNodeOption?: boolean }; ExitNodeStatus?: unknown };
      routes = parsed.Self?.PrimaryRoutes?.length ?? 0;
      exitNode = (parsed.ExitNodeStatus !== undefined && parsed.ExitNodeStatus !== null) || parsed.Self?.ExitNodeOption === true;
    } else {
      unknownReasons.push("tailscale status unreadable");
    }
  } catch {
    unknownReasons.push("tailscale status did not parse");
  }
  try {
    runSsh = prefs.ok ? tailscaleRunSshFromPrefs(prefs.stdout) : undefined;
    if (runSsh === undefined) unknownReasons.push("tailscale debug prefs unreadable");
  } catch {
    unknownReasons.push("tailscale debug prefs did not parse");
  }
  if ((routes ?? 0) > 0 || exitNode === true || runSsh === true) {
    rows.push({
      step: "tailscale-minimal-trust",
      status: "fail",
      detail: `subnet routes: ${routes ?? "unknown"}; exit node in use: ${exitNode ?? "unknown"}; Tailscale SSH enabled: ${runSsh ?? "unknown"}`,
      fix: "remove advertised routes / exit-node use (tailscale set) and disable Tailscale SSH: tailscale set --ssh=false",
    });
  } else if (routes === 0 && exitNode === false && runSsh === false) {
    rows.push({ step: "tailscale-minimal-trust", status: "pass", detail: "no advertised subnet routes; no exit-node use; Tailscale SSH disabled" });
  } else {
    rows.push({
      step: "tailscale-minimal-trust",
      status: "unknown",
      detail: `tailscale posture not fully determined (${unknownReasons.join("; ")})`,
      fix: "on the host: tailscale status --json && tailscale debug prefs --json; disable Tailscale SSH with tailscale set --ssh=false",
    });
  }

  // 7. daemon bound loopback/tailnet — never public. R2-B1: a SPECIFIC
  // public IP bind must fail exactly like a wildcard — pass is an
  // ALLOWLIST (loopback or the tailnet CGNAT range 100.64.0.0/10), never
  // "not wildcard".
  const ss = await sh("ss -tln 2>/dev/null | grep ':7433' || true");
  const ssOut = ss.ok ? ss.stdout : "";
  const listenAddrs = ssOut
    .split("\n")
    .map((line) => line.match(/(\S+):7433\b/)?.[1])
    .filter((a): a is string => a !== undefined);
  if (listenAddrs.length === 0) {
    rows.push({ step: "daemon-bind-not-public", status: "unknown", detail: "no listener on :7433 observed (daemon may be down)", fix: "start the daemon, then re-check: ss -tln | grep 7433" });
  } else {
    const isLoopbackOrTailnet = (addr: string): boolean => {
      const a = addr.replace(/^\[|\]$/g, "");
      if (a.startsWith("127.") || a === "::1") return true;
      const m = a.match(/^100\.(\d+)\./);
      return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
    };
    const offending = listenAddrs.filter((a) => !isLoopbackOrTailnet(a));
    rows.push(offending.length === 0
      ? { step: "daemon-bind-not-public", status: "pass", detail: `listener(s) bound loopback/tailnet only: ${listenAddrs.join(", ")}` }
      : { step: "daemon-bind-not-public", status: "fail", detail: `daemon listens on a non-loopback/non-tailnet address: ${offending.join(", ")}`, fix: "bind the daemon to loopback/tailnet only (OPENRIG daemon host config); never expose :7433 publicly" });
  }

  // 8+9. public reachability probes — only meaningful with a known PUBLIC address.
  if (opts.publicAddr) {
    for (const [step, port] of [["public-daemon-port-unreachable", 7433], ["public-ssh-unreachable-or-accepted", 22]] as const) {
      const probe = await deps.tcpProbe(opts.publicAddr, port, 5000);
      rows.push(probe === "open"
        ? { step, status: "fail", detail: `${opts.publicAddr}:${port} is publicly reachable`, fix: "remove the public allow rule / firewall the port (the smoke-test hardening bar: public :22/:7433 time out)" }
        : { step, status: "pass", detail: `${opts.publicAddr}:${port} not reachable (${probe})` });
    }
  } else {
    const unknownProbe = (step: string, port: number): CheckRow => ({
      step, status: "unknown",
      detail: `public reachability of :${port} not probed (no public address known — the registry target may be a tailnet alias)`,
      fix: `re-run with --public-addr <ip> to probe from this vantage`,
    });
    rows.push(unknownProbe("public-daemon-port-unreachable", 7433));
    rows.push(unknownProbe("public-ssh-unreachable-or-accepted", 22));
  }

  return rows;
}

export const POSTURE_ITEM_IDS = [
  "nonroot-openrig-user",
  "root-ssh-disabled",
  "key-only-ssh",
  "ufw-default-deny-incoming",
  "tailnet-ingress-allowed",
  "tailscale-minimal-trust",
  "daemon-bind-not-public",
  "public-daemon-port-unreachable",
  "public-ssh-unreachable-or-accepted",
] as const;

function renderRows(rows: CheckRow[], json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(rows));
    return;
  }
  const glyph = { pass: "✓", fail: "✗", unknown: "?", warn: "!" } as const;
  for (const r of rows) {
    console.log(`${glyph[r.status]} ${r.step}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`);
  }
}

function authPointer(h: HostEntry | ReverseHostEntry): string {
  if (h.transport === "ssh") return "ssh-key";
  return h.bearer_env ? `env:${h.bearer_env}` : h.bearer_file ? `file:${h.bearer_file}` : "—";
}

/** The entry's kind as list and the write verbs print it: its transport, or `pull` for a pull receiver (#3269). */

function entryKind(e: RegistryEntry): string {
  return isPullReceiverEntry(e) ? "pull" : e.transport;
}

/** The TRANSPORT cell of `rig host ls`: the transport, plus the #3269 queue-by-pull settings when set. */
function transportCell(h: HostEntry): string {
  const queue = [
    ...(h.queue_delivery === "pull" ? ["queue: pull"] : []),
    ...((h.transport === "ssh" || h.transport === "http") && h.queue_pull ? [`pulls queue${h.queue_pull_as ? ` as ${h.queue_pull_as}` : ""}`] : []),
  ];
  return queue.length > 0 ? `${h.transport} (${queue.join(", ")})` : h.transport;
}

/** Doctor's identity check on a newly paired entry: whether the host's own id was learned (or confirmed), and what was said. */
async function learnPairedIdentity(entry: HostEntry, deps: DoctorDeps): Promise<{ learned: boolean; detail: string; replyRoute?: { detail: string; fix?: string } }> {
  try {
    const rows = await doctorLegs(entry, deps);
    const identity = rows.find((r) => r.step === "host-identity-binding");
    if (identity?.status === "pass") {
      // The id is learned, yet replies that name it can still go to another entry (an earlier one that declares it): doctor's
      // own reply-route row says where, with its fix. The person's declared entry is never overridden here.
      const route = rows.find((r) => r.step === "reply-route");
      return route ? { learned: true, detail: identity.detail, replyRoute: { detail: route.detail, ...(route.fix ? { fix: route.fix } : {}) } }
        : { learned: true, detail: identity.detail };
    }
    const why = identity ?? rows.find((r) => r.status === "fail");
    return { learned: false, detail: why ? why.detail : "its health check named no host id" };
  } catch (err) {
    return { learned: false, detail: (err as Error).message };
  }
}

function printHostNextSteps(host: HostEntry, opts: { verified?: boolean } = {}): void {
  if (!opts.verified) console.log(`Verify it: rig host doctor ${host.id}`);
  if (host.transport !== "http") {
    console.log("Remote FEED requires an HTTP host entry. Pair its daemon URL with: rig host pair <url>");
    return;
  }
  const key = `feed.subscriptions.${host.id}.enabled`;
  if (!parseFeedHostSubscriptionKey(key)) {
    console.log(`For remote FEED, register this host with a different id: '${host.id}' is reserved by feed settings.`);
    return;
  }
  console.log("Remote FEED is off by default. To include this host's attention items, run locally:");
  console.log(`  rig config set ${key} true`);
}

export function hostCommand(doctorDepsOverride?: DoctorDeps): Command {
  const cmd = new Command("host").description("Manage the multi-host registry (~/.openrig/hosts.yaml)");
  const rewritesRegistry = "\nIt rewrites ~/.openrig/hosts.yaml from the fields it knows, so comments, formatting, unknown entry keys and other top-level keys aren't kept.";
  // #5755: how an ssh entry's installation settings combine (cross-host-executor.ts applies them to each rig command there).
  const remoteInstallation = [
    "",
    "On an ssh entry, --remote-home, --remote-cli and --remote-url select the installation that rig commands run over SSH",
    "use on that machine (rig ps, send, capture, whoami, host doctor and the other --host commands, and both calls of",
    "rig queue pull). Each is optional:",
    "  none of them                    the login shell's rig, home and daemon, as before",
    "  --remote-cli alone              that CLI, with the login shell's home and daemon",
    "  --remote-home alone             that home, and the daemon that home records (its daemon.json, else its config)",
    "  --remote-url alone              that daemon, with the login shell's home",
    "  --remote-home and --remote-url  that home and that daemon",
    "A home or a daemon URL first unsets the daemon address the login shell sets (OPENRIG_URL, OPENRIG_PORT, OPENRIG_HOST,",
    "their RIGGED_ names and OPENRIG_HEADERS_FILE) and sets OPENRIG_HOST_SELECTED=local, so neither another installation's",
    "address nor a host selection saved on that machine sends the command elsewhere. A home also unsets the credentials and",
    "database the login shell names in place of a home's own (OPENRIG_TERMINAL_BEARER_TOKEN, OPENRIG_AUTH_BEARER_TOKEN,",
    "OPENRIG_DB and RIGGED_DB), so that home's own are used; with a daemon URL alone they are kept. --remote-url is the",
    "daemon's origin as rig reaches it unchanged: http://<host>:<port> with a port other than 80, or https://<host> with an",
    "optional port, and at most one slash after it. A path, query, fragment, credentials, a backslash or port 0 are refused.",
    "With --remote-url alone the command keeps the login shell's home, and with it that home's identity, so rig queue pull",
    "from a separate installation needs its --remote-home too. With --remote-home and no --remote-url, a command that",
    "needs a daemon uses the selected home's daemon.json. If that file is unusable, rig warns on stderr. If the file",
    "is missing or unusable, rig uses a valid daemon.port from the same home's config.json. Without a valid endpoint,",
    "the command stops with an error naming the home. It never falls back to the default address or the login user's legacy",
    "record. An older remote rig that ignores this setting can still fall back as before. Commands that need no daemon,",
    "such as rig auth list, run without one.",
    "rig file copies and commands over http don't use these settings.",
  ].join("\n");

  cmd
    .command("add")
    .description("Add a host entry (validated with the registry loader's own rules)")
    .requiredOption("--id <id>", "Unique host id")
    .option("--host-id <hostId>", "Declared self id of a pull receiver (with no transport)")
    .option("--transport <transport>", "ssh or http (required, unless --queue-delivery pull adds a pull receiver)")
    .option("--target <target>", "SSH target (DNS name, ssh-config alias, or IP) — ssh transport")
    .option("--user <user>", "SSH user — ssh transport")
    .option("--url <url>", "Remote daemon base URL — http transport")
    .option("--bearer-env <name>", "Env var NAME holding the bearer token — http transport (optional pointer, never a value; omit both bearer flags for a tokenless daemon). The default scoped launch filters bearer variables named by a readable, parseable hosts.yaml; for a seat that runs cross-host commands, use --bearer-file with a file the sending process can read.")
    .option("--bearer-file <path>", "File PATH holding the bearer token — http transport (optional pointer, never a value; at most one bearer flag)")
    .option("--headers-file <path>", "File PATH of extra request headers for this host only, one Name: value per line (an access gateway's service token, for example) — http transport. Keep it 0600; its values are sent to this host's URL only, and a redirect isn't followed")
    .option("--queue-delivery <mode>", "pull: this host's queue rows are staged here for it to pull, never pushed. With no --transport, adds a pull receiver (no address)")
    .option("--queue-pull", "ssh or http transport: rig queue pull on this machine pulls the queue rows that host staged for it (over http, with the entry's bearer: that host's operator token, which pairing gives)")
    .option("--queue-pull-as <name>", "ssh or http transport, with --queue-pull: the receiver name to pull as on that host (default: this host's self id)")
    .option("--remote-home <path>", "ssh transport: absolute path of the OpenRig home on that machine, set as its OPENRIG_HOME (default: the login shell's)")
    .option("--remote-cli <path>", "ssh transport: absolute path of the rig CLI to run on that machine (default: the rig on the login PATH)")
    .option("--remote-url <url>", "ssh transport: origin of the daemon on that machine, http://<host>:<port> (not 80) or https://<host>[:<port>], set as its OPENRIG_URL (default: the login shell's, or with --remote-home the one that home records)")
    .option("--notes <text>", "Free-form operator note")
    .option("--json", "JSON output")
    .addHelpText("after", `${remoteInstallation}\n${rewritesRegistry}`)
    .action((opts: { id: string; hostId?: string; transport?: string; target?: string; user?: string; url?: string; bearerEnv?: string; bearerFile?: string; headersFile?: string; queueDelivery?: string; queuePull?: boolean; queuePullAs?: string; remoteHome?: string; remoteCli?: string; remoteUrl?: string; notes?: string; json?: boolean }) => {
      // A pull receiver (#3269) has no transport: it is never called. Every other entry still needs one.
      if (opts.transport === undefined && opts.queueDelivery !== "pull") {
        console.error("--transport <ssh|http> is required, or pass --queue-delivery pull with no --transport to add a pull receiver");
        process.exitCode = 1;
        return;
      }
      if (opts.hostId !== undefined && opts.transport !== undefined) {
        console.error("--host-id is for a pull receiver (pass --queue-delivery pull with no --transport)");
        process.exitCode = 1;
        return;
      }
      const rawEntry: Record<string, unknown> = { id: opts.id };
      if (opts.hostId !== undefined) rawEntry["hostId"] = opts.hostId;
      if (opts.transport !== undefined) rawEntry["transport"] = opts.transport;
      if (opts.target !== undefined) rawEntry["target"] = opts.target;
      if (opts.user !== undefined) rawEntry["user"] = opts.user;
      if (opts.url !== undefined) rawEntry["url"] = opts.url;
      if (opts.bearerEnv !== undefined) rawEntry["bearer_env"] = opts.bearerEnv;
      if (opts.bearerFile !== undefined) rawEntry["bearer_file"] = opts.bearerFile;
      if (opts.headersFile !== undefined) rawEntry["headers_file"] = opts.headersFile;
      if (opts.queueDelivery !== undefined) rawEntry["queue_delivery"] = opts.queueDelivery;
      if (opts.queuePull) rawEntry["queue_pull"] = true;
      if (opts.queuePullAs !== undefined) rawEntry["queue_pull_as"] = opts.queuePullAs;
      if (opts.remoteHome !== undefined) rawEntry["remote_home"] = opts.remoteHome;
      if (opts.remoteCli !== undefined) rawEntry["remote_cli"] = opts.remoteCli;
      if (opts.remoteUrl !== undefined) rawEntry["remote_url"] = opts.remoteUrl;
      if (opts.notes !== undefined) rawEntry["notes"] = opts.notes;

      const res = addHostEntry(rawEntry);
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, path: res.path, entry: res.entry }));
        return;
      }
      if (isPullReceiverEntry(res.entry)) {
        console.log(`Added pull receiver '${res.entry.id}' to ${res.path}`);
        console.log(`Queue rows for '${res.entry.id}' wait here until that host pulls them (rig queue pull).`);
        return;
      }
      console.log(`Added host '${res.entry.id}' (${res.entry.transport}) to ${res.path}`);
      if (!isReverseEntry(res.entry)) printHostNextSteps(res.entry);
    });

  cmd
    .command("select")
    .description("Select which host you are viewing/acting on (persisted; 'local' returns to this host)")
    .argument("<id>", "A registered host id, or 'local'")
    .option("--json", "JSON output")
    .action(async (id: string, opts: { json?: boolean }) => {
      // Validate BEFORE persisting: 'local' is always legal; anything
      // else must be a registered host id.
      if (id !== "local") {
        const registryPath = defaultHostRegistryPath();
        const loaded = existsSync(registryPath) ? loadHostRegistry(registryPath) : null;
        if (!loaded || !loaded.ok) {
          console.error(
            loaded && !loaded.ok
              ? loaded.error
              : `cannot select '${id}': no hosts registered (no registry at ${registryPath}). Add one first: rig host add --id <id> --transport <ssh|http> ...`,
          );
          process.exitCode = 1;
          return;
        }
        const ids = selectableHostEntries(loaded.registry).map((h) => h.id);
        if (!ids.includes(id)) {
          console.error(
            `cannot select '${id}': not a registered host id. Registered: ${ids.length > 0 ? ids.join(", ") : "(none)"}. Add it first: rig host add --id ${id} --transport <ssh|http> ... (or select 'local').`,
          );
          process.exitCode = 1;
          return;
        }
      }
      // ONE write path: the daemon config write (the CLI is a thin
      // client — arch FR-1 ruling). Daemon-down surfaces the existing
      // structured connection error (trade named in the PRD).
      const client = new DaemonClient();
      let res: { status: number; data: { ok?: boolean; error?: string } };
      try {
        res = await client.post<{ ok?: boolean; error?: string }>(
          `/api/config/${encodeURIComponent("host.selected")}`,
          { value: id },
        );
      } catch (err) {
        // Daemon down: the existing structured connection error, named
        // trade in the PRD (selection writes need the local daemon up).
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      if (res.status !== 200 || res.data?.error) {
        console.error(res.data?.error ?? `daemon config write failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, selected: id }));
        return;
      }
      console.log(id === "local" ? "Selected host: local (this host)" : `Selected host: ${id}`);
      console.log(id === "local" ? "Commands run against this host." : `Flagless commands that support --host now run against '${id}'. Return with: rig host select local`);
    });

  cmd
    .command("rename")
    .description("Rename THIS host's display name (renders in dashboard, explorer, ls, whoami)")
    .argument("<name>", 'The new display name, e.g. "Mac mini 2"')
    .option("--json", "JSON output")
    .action(async (name: string, opts: { json?: boolean }) => {
      // OPR.0.4.6.MH1 FR-4 — one stored name (the settings twins, arch
      // Ruling 1), one write path (the daemon config write, same as
      // select). The name is free text; only emptiness is rejected.
      const trimmed = name.trim();
      if (!trimmed) {
        console.error("host name must not be empty");
        process.exitCode = 1;
        return;
      }
      const client = new DaemonClient();
      let res: { status: number; data: { ok?: boolean; error?: string } };
      try {
        res = await client.post<{ ok?: boolean; error?: string }>(
          `/api/config/${encodeURIComponent("host.name")}`,
          { value: trimmed },
        );
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      if (res.status !== 200 || res.data?.error) {
        console.error(res.data?.error ?? `daemon config write failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, name: trimmed }));
        return;
      }
      console.log(`This host is now named: ${trimmed}`);
    });

  cmd
    .command("edit")
    .description("Edit a host entry (id and transport stay fixed; an empty string clears an optional field)")
    .argument("<id>", "A registered host id")
    .option("--host-id <hostId>", "Declared self id of a pull receiver (empty string clears the value)")
    .option("--target <target>", "SSH target — ssh transport")
    .option("--user <user>", "SSH user — ssh transport (empty string clears the value)")
    .option("--url <url>", "Remote daemon base URL — http transport")
    .option("--headers-file <path>", "File PATH of extra request headers for this host only, one Name: value per line — http transport (empty string clears the value)")
    .option("--queue-delivery <mode>", "pull: stage this host's queue rows here for it to pull (ssh or http transport; empty string clears the value)")
    .option("--queue-pull", "Pull the queue rows that host stages for this one (ssh transport, or http with that host's operator token as the bearer)")
    .option("--no-queue-pull", "Stop pulling from that host (clears queue_pull; clear --queue-pull-as with it)")
    .option("--queue-pull-as <name>", "Receiver name to pull as on that host (ssh or http transport, with queue_pull; empty string clears the value)")
    .option("--remote-home <path>", "ssh transport: absolute path of the OpenRig home on that machine, set as its OPENRIG_HOME (empty string clears the value)")
    .option("--remote-cli <path>", "ssh transport: absolute path of the rig CLI to run on that machine (empty string clears the value)")
    .option("--remote-url <url>", "ssh transport: origin of the daemon on that machine, http://<host>:<port> (not 80) or https://<host>[:<port>], set as its OPENRIG_URL (empty string clears the value)")
    .option("--notes <text>", "Free-form operator note (empty string clears the value)")
    .option("--typing-off <seats>", "Seats on that machine (member@rig, comma-separated) whose input this machine's daemon doesn't relay: watching, capture and queue work still pass; the daemon reads it for each frame and send, so no restart — http or reverse transport (empty string clears the value). It covers what goes through this daemon's relay: typing and sends from Studio, and every --host verb to a machine that dials in. A rig send --host (or rig_send with a host) from here to an http entry goes from the CLI straight to that machine's daemon, outside the relay, so this list doesn't stop it; nor does it stop that machine's own users")
    .option("--json", "JSON output")
    .addHelpText("after", `${remoteInstallation}\n${rewritesRegistry}`)
    .action(async (id: string, opts: { hostId?: string; target?: string; user?: string; url?: string; headersFile?: string; queueDelivery?: string; queuePull?: boolean; queuePullAs?: string; remoteHome?: string; remoteCli?: string; remoteUrl?: string; notes?: string; typingOff?: string; json?: boolean }) => {
      const changes: Record<string, unknown> = {};
      if (opts.hostId !== undefined) changes["hostId"] = opts.hostId;
      if (opts.target !== undefined) changes["target"] = opts.target;
      if (opts.user !== undefined) changes["user"] = opts.user;
      if (opts.url !== undefined) changes["url"] = opts.url;
      if (opts.headersFile !== undefined) changes["headers_file"] = opts.headersFile;
      if (opts.queueDelivery !== undefined) changes["queue_delivery"] = opts.queueDelivery;
      // --no-queue-pull clears the key, the way an empty string clears a text field.
      if (opts.queuePull !== undefined) changes["queue_pull"] = opts.queuePull ? true : "";
      if (opts.queuePullAs !== undefined) changes["queue_pull_as"] = opts.queuePullAs;
      if (opts.remoteHome !== undefined) changes["remote_home"] = opts.remoteHome;
      if (opts.remoteCli !== undefined) changes["remote_cli"] = opts.remoteCli;
      if (opts.remoteUrl !== undefined) changes["remote_url"] = opts.remoteUrl;
      if (opts.notes !== undefined) changes["notes"] = opts.notes;
      // typing_off: a list in the registry; an empty string clears it, as for the text fields.
      if (opts.typingOff !== undefined) changes["typing_off"] = opts.typingOff.trim() === "" ? "" : opts.typingOff.split(",").map((s) => s.trim()).filter(Boolean);

      const res = updateHostEntry(id.trim(), changes);
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      const wasSelected = readSelectedHost() === res.entry.id;
      // #4345: an edit that ends pull delivery leaves the rows staged for that receiver where they are, and they stop
      // listing until it is set again. A warning only: the edit has happened, and a failed count read doesn't undo it.
      const endedPull = (res.previous as HostEntry).queue_delivery === "pull" && (res.entry as HostEntry).queue_delivery !== "pull";
      const stagedRows = endedPull ? await (doctorDepsOverride?.stagedRowsFor ?? stagedRowsFromDaemon)(res.entry.id) : undefined;
      const pullWarning = stagedRows === undefined ? undefined
        : stagedRows === null
          ? `couldn't check whether rows are still staged for '${res.entry.id}'; any that are stay staged here, and its pull fails until you run: rig host edit ${res.entry.id} --queue-delivery pull`
          : stagedRows > 0
            ? `${stagedRows} staged ${stagedRows === 1 ? "row still waits" : "rows still wait"} for '${res.entry.id}' to pull. ${stagedRows === 1 ? "It stays" : "They stay"} staged here, and its pull fails until you run: rig host edit ${res.entry.id} --queue-delivery pull`
            : undefined;
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, path: res.path, entry: res.entry, wasSelected, ...(stagedRows === undefined ? {} : { stagedRows }), ...(pullWarning ? { warning: pullWarning } : {}) }));
        return;
      }
      console.log(`Updated host '${res.entry.id}' (${entryKind(res.entry)}) at ${res.path}`);
      for (const key of Object.keys(changes) as string[]) {
        const rec = (e: RegistryEntry) => e as unknown as Record<string, unknown>;
        const before = rec(res.previous)[key];
        const after = rec(res.entry)[key];
        if (before !== after) {
          console.log(`  ${key}: ${before === undefined ? "(unset)" : String(before)} → ${after === undefined ? "(cleared)" : String(after)}`);
        }
      }
      if (wasSelected) console.log(`note: '${res.entry.id}' is the selected host — it was edited in place and the selection still points at it.`);
      if (pullWarning) console.log(`warning: ${pullWarning}`);
    });

  cmd
    .command("remove")
    .description("Remove a host entry, and the token file rig host pair wrote for it (other credential files, the learned identity and the selection stay as they are)")
    .argument("<id>", "A registered host id")
    .option("--json", "JSON output")
    .addHelpText("after", rewritesRegistry)
    .action(async (id: string, opts: { json?: boolean }) => {
      // A machine that dials in is forgotten through this daemon, which also closes its live channel at once and deletes the token
      // file pairing wrote (so pairing it again starts clean). Every other entry is edited here, as before.
      const loaded = loadHostRegistry();
      const reverse = loaded.ok ? loaded.registry.reverseHosts?.find((r) => r.id === id.trim()) : undefined;
      if (reverse) {
        // The entry was read from this home's registry, so this home's daemon removes it. OPENRIG_URL naming another daemon would remove
        // that daemon's entry of the same id (its channel and credential with it) and leave this one: said, and nothing is removed.
        const own = homeDaemonUrl(), selected = readOpenRigUrl();
        if (selected && normalizeOpenRigUrl(selected) !== normalizeOpenRigUrl(own)) {
          console.error(`'${reverse.id}' is in this home's host registry (${defaultHostRegistryPath()}), whose daemon is ${own}, but OPENRIG_URL points at ${selected}. Removing it there would remove that daemon's '${reverse.id}' and leave this one. Nothing was removed. Unset OPENRIG_URL to remove it here, or run rig host remove where that daemon's home is.`);
          process.exitCode = 1;
          return;
        }
        let r: { status: number; data: { ok?: boolean; error?: string; message?: string; tokenFileRemoved?: boolean; path?: string } };
        try { r = await new DaemonClient(own).post("/api/hosts/remove", { id: reverse.id }, { headers: operatorAuthHeaders() }); }
        catch (err) { console.error(`${(err as Error).message}. Couldn't confirm whether '${reverse.id}' was removed. Check rig host list before trying again; this daemon removes machines that dial in and closes their live channels.`); process.exitCode = 1; return; }
        if (r.status !== 200 || !r.data?.ok) { console.error(r.data?.message ?? r.data?.error ?? `remove failed (HTTP ${r.status})`); process.exitCode = 1; return; }
        if (opts.json) { console.log(JSON.stringify({ ok: true, entry: reverse, tokenFileRemoved: r.data.tokenFileRemoved ?? false })); return; }
        console.log(`Forgot '${reverse.id}' (a machine that dials in): its live channel is closed${r.data.tokenFileRemoved ? " and its pairing token file deleted" : ""}. To link it again: rig host dial-home on that machine, with a new attempt from here.`);
        return;
      }
      const res = removeHostEntry(id.trim());
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      const wasSelected = readSelectedHost() === res.entry.id;
      // The token file pairing wrote goes with the entry, as the daemon's remove does, so rig host pair to the same machine starts clean.
      const token = removePairingTokenFile(res.entry as { id: string; bearer_file?: string });
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, path: res.path, entry: res.entry, wasSelected, ...(token ? { tokenFileRemoved: token.removed } : {}) }));
        return;
      }
      console.log(`Removed host '${res.entry.id}' (${entryKind(res.entry)}) from ${res.path}${token?.removed ? `, and deleted the token file pairing wrote (${token.path})` : ""}`);
      if (token && !token.removed) console.log(`note: the token file pairing wrote (${token.path}) couldn't be deleted; delete it before pairing this machine again.`);
      if (wasSelected) console.log(`note: '${res.entry.id}' was the selected host — the selection still points at '${res.entry.id}' and was NOT changed. Pick another: rig host select <id>`);
    });

  cmd
    .command("pair")
    .description("Pair with a remote host from one pasted address — one approval on the target, done (FR-6)")
    .argument("<url>", "The target daemon's address (http[s]://host:port, or host:port); that daemon must run with OPENRIG_AUTH_BEARER_TOKEN set")
    .option("--id <id>", "Registry id for the new host (default: derived from the hostname)")
    .option("--timeout <seconds>", "How long to wait for the target-side approval; the request stays open that long on the target (a target older than this CLI keeps it 10 minutes)", "600")
    .option("--human <address>", "Registered @external approval recipient on the target (required when several exist)")
    .option("--headers-file <path>", "Absolute path of a file of extra request headers for this target, one Name: value per line (a sign-in door's pass): sent on the pairing requests and kept on the new entry")
    .option("--json", "JSON output")
    .action(async (rawUrl: string, opts: { id?: string; timeout?: string; json?: boolean; human?: string; headersFile?: string }) => {
      // OPR.0.4.6.MH1 FR-6 — THE founder-simple add path: one pasted
      // address, one approval ON the target, done. The flag-heavy
      // `rig host add` stays as the unchanged advanced path. B1: the CLI
      // keeps its direct-fs write (addHostEntry); the browser surface
      // pairs through its local daemon — both converge on the ONE write
      // contract.
      let target: URL;
      try {
        target = new URL(/^https?:\/\//.test(rawUrl.trim()) ? rawUrl.trim() : `http://${rawUrl.trim()}`);
      } catch {
        console.error(`'${rawUrl}' is not a usable address. Paste the target daemon's URL, e.g. http://vps-a:7433`);
        process.exitCode = 1;
        return;
      }
      const targetBase = target.origin;
      const deps = doctorDepsOverride ?? defaultDoctorDeps();

      // B1 fixback (guard code-review 2026-07-07): PREFLIGHT before any
      // network call or credential mutation. The candidate entry runs the
      // SAME validation contract the add will use (duplicate ids, reserved
      // ids, invalid existing registry all fail HERE — before the target
      // is asked for approval), and a pre-existing token file is
      // pre-existing CREDENTIAL STATE: rejected, never overwritten, and
      // never deleted by this request's cleanup.
      const id = (opts.id ?? "").trim() || target.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "-").replace(/\./g, "-").replace(/^-+|-+$/g, "") || "paired-host";
      // A target behind a sign-in door admits only a request with its pass: the headers file is checked before the target is contacted,
      // read again for each request (a renewer may replace the pass meanwhile), never sent after a redirect, and kept on the entry.
      const headersFile = opts.headersFile !== undefined ? opts.headersFile.trim() : undefined;
      if (headersFile !== undefined && (!headersFile || !isAbsolute(headersFile))) {
        console.error(`--headers-file needs an absolute path (got '${opts.headersFile}')`);
        process.exitCode = 1;
        return;
      }
      const pairHeaders = () => readHostHeaders({ id, ...(headersFile ? { headers_file: headersFile } : {}) });
      {
        const first = pairHeaders();
        if (!first.ok) { console.error(`cannot pair: ${first.detail}`); process.exitCode = 1; return; }
      }
      const secretsDir = join(getOpenRigHome(), "secrets");
      const tokenPath = join(secretsDir, `host-${id}.token`);
      {
        const registryPath = defaultHostRegistryPath();
        // #3269: every entry, pull receivers too, so an id a pull receiver holds fails here and not after the approval.
        let existing: RegistryEntry[] = [];
        if (existsSync(registryPath)) {
          const loaded = loadHostRegistry(registryPath);
          if (!loaded.ok) {
            console.error(`cannot pair: ${loaded.error}`);
            process.exitCode = 1;
            return;
          }
          existing = allRegistryEntries(loaded.registry);
        }
        const preflight = validateHostRegistry(
          { hosts: [...existing, { id, transport: "http", url: targetBase, bearer_file: tokenPath, ...(headersFile ? { headers_file: headersFile } : {}) }] },
          registryPath,
        );
        if (!preflight.ok) {
          console.error(`cannot pair as '${id}': ${preflight.error}`);
          process.exitCode = 1;
          return;
        }
        if (existsSync(tokenPath)) {
          console.error(`a credential file already exists at ${tokenPath} — pre-existing credential state is never overwritten. Pass --id <different-id>, or remove the file yourself if you know it is stale.`);
          process.exitCode = 1;
          return;
        }
      }

      const httpPost = deps.httpPost ?? (async (url: string, payload: unknown, headers?: Record<string, string>, redirect?: "manual") => {
        const res = await fetch(url, {
          method: "POST",
          headers: { ...(headers ?? {}), "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          ...(redirect ? { redirect } : {}),
          signal: AbortSignal.timeout(10_000),
        });
        return { status: res.status, body: await res.text() };
      });
      const parseJson = (s: string): Record<string, unknown> => {
        try { return JSON.parse(s) as Record<string, unknown>; } catch { return {}; }
      };

      // The wait is BOUNDED: a non-finite or overflowing --timeout is clamped to
      // MAX_PAIR_TIMEOUT_MS, so a target that stops answering can never spin the
      // retry loop forever. Values that work today keep their wait. The target
      // keeps the request open as long as this side waits, and its approval says so.
      const timeoutMs = resolvePairTimeoutMs(opts.timeout);
      let issued: { pairId?: string; code?: string; approvalQitemId?: string; error?: string; message?: string;
        person?: string; owner?: string | null; ownerNote?: string; noReader?: string };
      try {
        const sent = pairHeaders();
        if (!sent.ok) { console.error(`cannot pair: ${sent.detail}`); process.exitCode = 1; return; }
        const res = await httpPost(`${targetBase}/api/hosts/pair-request`, {
          requester: `${userInfo().username}@${osHostname()}`,
          // Shown to the target's person as this side's own description.
          machine: osHostname(),
          platform: process.platform,
          ...(opts.human ? { human: opts.human } : {}),
          timeoutMs,
        }, sent.headers, headersFile ? "manual" : undefined);
        if (headersFile && res.status >= 300 && res.status < 400) {
          console.error(`pairing refused: ${targetBase} ${redirectNotFollowed(res.status)}`);
          process.exitCode = 1;
          return;
        }
        issued = parseJson(res.body) as typeof issued;
        if (res.status !== 200 || !issued.pairId || !issued.code) {
          console.error(issued.message ?? `pairing refused: target responded HTTP ${res.status}${issued.error ? ` (${issued.error})` : ""}`);
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        console.error(`could not reach ${targetBase}: ${(err as Error).message}`);
        process.exitCode = 1;
        return;
      }

      if (!opts.json) {
        console.log(`Pairing code: ${issued.code}`);
        console.log(`Waiting for approval on the target (its attention queue carries item ${issued.approvalQitemId ?? "?"}).`);
        // A target that says who was asked and who reads the answer: name them. An older target keeps the general text.
        if (issued.person) {
          console.log(`The request went to ${issued.person} on the target.`);
          console.log(issued.owner
            ? `${issued.owner} reads their answer and decides${issued.ownerNote ? ` (${issued.ownerNote}, so ${issued.owner} reads it instead)` : ""}.`
            // The target's own words: none reads answers, or it couldn't tell. Never a categorical "nobody" over an unknown.
            : `On the target: ${issued.noReader ?? "it didn't say whether an agent reads answers there"}. The request names how to decide directly on the target.`);
        } else console.log("On the target, its person answers the pairing request in the TUI (rig tui, then attention), on Steering, or in Slack: with Approve or Deny, or in their own words. On a 0.7.11 or later target with a kernel operator, the operator reads the answer and decides (a stopped operator's answer waits for it); on a target with no kernel operator, Approve and Deny decide, and typed words are kept and the person is asked again. On an older target any typed reply approves.");
        console.log(`On a 0.7.11 or later target, anyone at its terminal with its operator bearer token can also decide: rig host approve ${issued.code} (or rig host deny ${issued.code}), with OPENRIG_AUTH_BEARER_TOKEN set or --bearer <token>.`);
      }

      // A note names the bound actually used so a clamped value is not silently absorbed.
      if (!opts.json && timeoutMs === MAX_PAIR_TIMEOUT_MS) {
        console.log(`Waiting up to ~${(MAX_PAIR_TIMEOUT_MS / 86_400_000).toFixed(1)} days for approval on the target (--timeout capped at the maximum).`);
      }
      // Poll at once, then every 2 s, never sleeping past the deadline: the target keeps the request open only as long
      // as this side waits, so a short --timeout still sees an approval that's already there.
      const deadline = Date.now() + timeoutMs;
      let outcome: { status?: string; token?: string } = {};
      let headersProblem = "";
      for (;;) {
        try {
          const sent = pairHeaders();
          // An unreadable headers file isn't a passing failure: stop with the reader's own words, never wait out the timeout.
          if (!sent.ok) { outcome = { status: "headers" }; headersProblem = sent.detail; break; }
          const res = await deps.httpGet(`${targetBase}/api/hosts/pair-request/${issued.pairId}`, sent.headers, headersFile ? "manual" : undefined);
          if (headersFile && res.status >= 300 && res.status < 400) { outcome = { status: "redirected" }; break; }
          outcome = parseJson(res.body) as typeof outcome;
          if (outcome.status && outcome.status !== "pending") break;
        } catch {
          // transient poll failure: keep waiting until the deadline
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(2000, remaining)));
      }

      if (outcome.status !== "approved" || !outcome.token) {
        const why = outcome.status === "denied" ? "the target DENIED the pairing"
          : outcome.status === "expired" ? "the pairing EXPIRED on the target"
          : outcome.status === "headers" ? `the headers file stopped being usable while waiting (${headersProblem})`
          : outcome.status === "redirected" ? `${targetBase} redirected its answer; not followed, so the extra headers didn't go to another address`
          : "no approval arrived before the timeout";
        console.error(`pairing failed: ${why}. Nothing was persisted (no registry entry, no token file).`);
        process.exitCode = 1;
        return;
      }

      // Approved: token → EXCLUSIVE-CREATE 0600 file (open flag "wx" —
      // rev1-r2 B3: check-then-rename had a window where a concurrent
      // same-id pair could clobber the winner's file and then delete it
      // on its own add failure; "wx" is atomic at the filesystem, so
      // creation SUCCESS is the proof of ownership the cleanup relies
      // on), then the registry entry via the ONE shipped write path.
      // addHostEntry re-validates authoritatively (the registry may have
      // changed since preflight).
      const written = Buffer.from(`${outcome.token}\n`);
      try {
        mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
        writeFileSync(tokenPath, written, { mode: 0o600, flag: "wx" });
      } catch (err) {
        // A write that failed after creating the file leaves a part of ours: removed (EEXIST is someone else's file, never touched).
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") undoPairingTokenFile(tokenPath, written);
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          console.error(`a credential file appeared at ${tokenPath} during pairing — refusing to overwrite it. Nothing was persisted by this request.`);
        } else {
          console.error(`failed to store the pairing token: ${(err as Error).message}`);
        }
        process.exitCode = 1;
        return;
      }
      // The file's ownership marker, as the daemon's pairing writes it: without it, rig host remove leaves the file behind and pairing
      // this id again refuses. A marker that can't be written undoes this pairing's own file, so nothing half-paired stays.
      // What the undo did, said as it happened: removed, or left because the file no longer holds this request's bytes.
      const undone = (removed: boolean) => removed ? "The token file (created by this request) was removed, so nothing persisted"
        : `The token file at ${tokenPath} no longer holds this request's token (another writer's, or gone), so it was left as it is; nothing of this request's persisted`;
      try { recordPairingTokenFile(tokenPath, written); } catch (err) {
        const removed = undoPairingTokenFile(tokenPath, written);
        console.error(`pairing approved, but its token file's ownership marker couldn't be written (${(err as Error).message}). ${undone(removed)}; pair again.`);
        process.exitCode = 1;
        return;
      }
      const added = addHostEntry({
        id,
        transport: "http",
        url: targetBase,
        bearer_file: tokenPath,
        ...(headersFile ? { headers_file: headersFile } : {}),
        notes: `paired ${new Date().toISOString().slice(0, 10)}`,
      });
      if (!added.ok) {
        // Only this request's own file and marker go: a file another writer put there in between stays.
        const removed = undoPairingTokenFile(tokenPath, written);
        console.error(`pairing approved but the registry write failed: ${added.error}. ${undone(removed)}.`);
        process.exitCode = 1;
        return;
      }
      // The paired host's own id, learned now through doctor's identity check, so a reply line that names that id resolves to
      // this entry without a separate rig host doctor. The pairing stands either way; when the id can't be learned now, the
      // remaining step is said, never a refusal.
      const entry = added.entry;
      // Pairing writes an http entry; the guard only narrows the registry's entry type for the identity check.
      const identity = isPullReceiverEntry(entry) || isReverseEntry(entry)
        ? { learned: false, detail: "the entry written isn't an http entry" }
        : await learnPairedIdentity(entry, deps);
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, entry: added.entry, identity }));
        return;
      }
      console.log(`Paired. Host '${id}' registered (${targetBase}, bearer_file ${tokenPath}).`);
      console.log(identity.learned
        ? `Its host id: ${identity.detail}.`
        : `Its host id isn't learned yet (${identity.detail}): run rig host doctor ${id}, so replies that name it resolve here.`);
      const route = "replyRoute" in identity ? identity.replyRoute : undefined;
      if (route) console.log(`Replies don't reach this entry yet: ${route.detail}.${route.fix ? ` To fix: ${route.fix}.` : ""}`);
      if (!isPullReceiverEntry(added.entry) && !isReverseEntry(added.entry)) printHostNextSteps(added.entry, { verified: identity.learned && !route });
    });

  // The explicit decision on a pairing request made to THIS host: run by the agent that reads the person's answer, or by
  // a person at a terminal here. One decision per request; the daemon records who made it.
  // this machine links to a home that can't reach it, and dials that home from then on (this daemon holds the channel).
  cmd
    .command("dial-home")
    .description("Link this machine to a home machine that can't reach it: this machine dials the home machine and keeps the link through restarts")
    .argument("[address]", "The home machine's reachable HTTP(S) dial address; use dialUrl from its link attempt when supplied")
    .option("--attempt <id>", "The link attempt's ID, made on the home machine (single use, 10 minutes)")
    .option("--status", "Show this machine's link to its home machine")
    .option("--remove", "Stop dialing and forget the home machine (the home machine forgets this machine separately)")
    .option("--headers-file <path>", "A home behind a sign-in door: a private file of 'Name: value' lines (the door's pass) sent on every dial; this daemon reads it each time, so a renewed pass is used")
    .addHelpText("after", `
The home machine is the other OpenRig machine this one links to. Its daemon must have reverse-channel support enabled (OPENRIG_REVERSE_CHANNEL=1).

On the home daemon, create an attempt with POST /api/hosts/reverse-attempts and JSON {"id":"office","requester":"home"}. Here, office is the name for this machine in the home's host list; home is the name shown on the pairing request. Use that daemon's operator bearer token if configured.

The response gives the attempt ID. When OPENRIG_REVERSE_DIAL_URL is configured on the home daemon, it also gives dialUrl and the complete command. Otherwise, use the home's reachable HTTP(S) address.

If the home machine requires sign-in (a sign-in door in front of its daemon), add --headers-file <path> with the door's pass, the same file format as a host's headers_file. This daemon reads it for every dial.

Run rig host dial-home <address> --attempt <id> on this machine. Read the matching code on the home daemon with GET /api/hosts/reverse-attempts/<id> (using the same operator token), then approve here with rig host approve <code>. On approval, the home machine receives this machine's link token: OPENRIG_AUTH_BEARER_TOKEN when OpenRig here runs with one, otherwise a private file OpenRig makes on the first link (secrets/link-token in the OpenRig home), with no restart. That file is only what the link uses; it doesn't change what this machine's own routes check.

If OPENRIG_AUTH_BEARER_TOKEN is later set to a different value, it wins and the home no longer recognizes this machine: link again, or set it to the file's value.

Replying to the home by queue: linking lets the home reach this machine, not this machine reach the home, and the link doesn't collect rows staged here. The home pulls them only through an ssh entry of its own for this machine with queue_pull, which this machine can't see. Without that, a rig queue create to the home (a seat's reply to a person there) needs this machine to pair with the home:
  1. If a pull receiver stands for the home here, remove it: rig host remove <alias>. A pull receiver for the home keeps every create staged, even after pairing (and pairing under its alias is refused while it's there). If it's an http entry set to receive by pull, it already has the home's address: rig host edit <alias> --queue-delivery "" makes it push instead, then rig host doctor <alias> checks that it reaches the home, and step 2 isn't needed.
  2. rig host pair <the home's address> --id <alias>, adding --headers-file with the file dial-home uses when the home is behind a sign-in door. A person on the home approves it there (or someone at its terminal runs rig host approve <code>). Pairing gives this machine the home's operator token: full access to the home's API, not only replies. Pairing also learns the home's host id, so replies that name it resolve to this entry, unless an entry listed earlier answers for that id: pairing then says which, and how to fix it. If it says the id isn't learned yet, run rig host doctor <alias>.
  3. Rows staged for the home before you paired stay staged here, and pairing doesn't send them (rig queue staged --state all lists them). Send them with rig queue staged --push --for <alias>: each goes as its own create with its own id. A row whose sender this machine proved isn't made twice, even if a pull already took it or you run the push again. One without a proven sender (staged with no seat, marked origin-unknown, or relayed here from another host) arrives as a new row each time, so check the home before you push it again. Don't send their work again as new creates: a staged row can still arrive (a pull that listed it can still accept it, and restoring pull delivery lists it again), and a new create would make it twice.
A create whose outcome was unknown is retried only with the --id it printed, never as a new create.`)
    .option("--bearer <token>", "This daemon's operator bearer token (or set OPENRIG_AUTH_BEARER_TOKEN)")
    .option("--json", "JSON output")
    .action(async (homeUrl: string | undefined, opts: { attempt?: string; status?: boolean; remove?: boolean; bearer?: string; json?: boolean; headersFile?: string }) => {
      type State = { state: string; homeUrl?: string; hostId?: string; code?: string | null; since?: string; nextDialAt?: string; at?: string;
        lastLink?: { outcome: string; at: string; attempt?: string; why?: string; blocked?: true; home?: string }; config?: { homeUrl: string; hostId: string } | null; error?: string; message?: string; removed?: boolean; bufferedBytes?: number; reason?: string; attempt?: string };
      const client = new DaemonClient();
      const say = (st: State): string => {
        switch (st.state) {
          case "connected": return `Linked to ${st.homeUrl} as '${st.hostId}': connected since ${st.since}.${typeof st.bufferedBytes !== "number" ? "" : st.bufferedBytes > 0 ? ` ${st.bufferedBytes} bytes are waiting to be sent.` : " Nothing is waiting to be sent."}`;
          case "connecting": return `Linked to ${st.homeUrl} as '${st.hostId}': connecting.`;
          case "waiting": return st.reason === "door"
            ? `Linked to ${st.homeUrl} as '${st.hostId}': the home's sign-in door refused this machine's pass (next try ${st.nextDialAt}). If the pass expired, put a new one in the headers file; it's read again at the next dial.`
            : st.reason === "redirect"
              ? `Linked to ${st.homeUrl} as '${st.hostId}': the home's address answered with a redirect, as a sign-in door does without a pass it takes (next try ${st.nextDialAt}). Check the headers file and the address.`
              : `Linked to ${st.homeUrl} as '${st.hostId}': waiting for the home machine (next try ${st.nextDialAt}).`;
          case "refused": return `The home machine (${st.homeUrl}) refused this machine's last dial (HTTP 401). If this machine was forgotten there or its operator token changed, link it again with a new attempt made on the home machine.`;
          case "no-token": return `Linked to ${st.homeUrl}, but not dialing: this machine has no link token (OPENRIG_AUTH_BEARER_TOKEN, or the file linking made), so it has no grant to present. Link it again with a new attempt made on the home machine.`;
          case "linking": return st.code ? `Waiting for approval on this machine: if the home machine shows code ${st.code}, approve it with rig host approve ${st.code}.` : `Connecting to ${st.homeUrl}…`;
          default: return st.config ? `Linked to ${st.config.homeUrl}, not dialing right now.` : "This machine isn't linked to a home machine.";
        }
      };
      try {
        if (opts.remove) {
          const r = await client.delete<State>("/api/hosts/dial-home", { headers: operatorAuthHeaders(opts.bearer) });
          if (r.status !== 200) { console.error(r.data?.message ?? r.data?.error ?? `HTTP ${r.status}`); process.exitCode = 1; return; }
          console.log(opts.json ? JSON.stringify(r.data) : r.data.removed ? "Stopped dialing and forgot the home machine. The home machine still lists this machine until it's forgotten there." : "This machine wasn't linked to a home machine.");
          return;
        }
        if (opts.status || !homeUrl) {
          const r = await client.get<State>("/api/hosts/dial-home");
          // A refusal or error is said as one, never rendered as a link state ("isn't linked").
          if (r.status !== 200) { console.error(r.data?.message ?? r.data?.error ?? `HTTP ${r.status}`); process.exitCode = 1; return; }
          console.log(opts.json ? JSON.stringify(r.data) : say(r.data));
          return;
        }
        if (!opts.attempt) { console.error("Give the link attempt's ID from the home machine: rig host dial-home <address> --attempt <id>"); process.exitCode = 1; return; }
        const headersFile = opts.headersFile !== undefined ? opts.headersFile.trim() : undefined;
        if (headersFile !== undefined && (!headersFile || !isAbsolute(headersFile))) { console.error(`--headers-file needs an absolute path (got '${opts.headersFile}')`); process.exitCode = 1; return; }
        if (headersFile && headersFileOpenToOthers(headersFile)) console.error(`warning: ${headersFile} can be read by other users of this machine (chmod 600 ${headersFile})`);
        // Everything linking needs on this machine, said together before anything is sent: the home's attempt is used up by a dial
        // whose pairing is refused here. The check only advises: a daemon too old to say (no setup), or a read of it that fails, links as
        // before, and a check that couldn't tell is said and doesn't stop the link (the pairing's approval here still decides).
        const auth = operatorAuthHeaders(opts.bearer);
        type Setup = { operatorToken?: string; linkToken?: string; tokenRemedy?: string; approver?: { message?: string } | null; approverUnknown?: string; unspent?: string };
        let setup: Setup | undefined;
        try { const before = await client.get<State & { setup?: Setup }>("/api/hosts/dial-home"); setup = before.status === 200 ? before.data?.setup : undefined; }
        catch { setup = undefined; }
        const unspent = setup?.unspent ?? "This run sent nothing to the home, so it didn't use the link command. Once that's done, run the same command again if it's still unused and under 10 minutes old; otherwise make a new one on the home.";
        if (setup) {
          // operatorToken is what OpenRig's routes check; linkToken (a daemon that makes the link's token itself) says linking needs
          // no token here when the check has none. An older daemon without it can't link without one.
          const steps = [
            ...(setup.operatorToken === "absent" ? (setup.linkToken ? [] : [setup.tokenRemedy ?? "OpenRig on this machine runs without an operator token (OPENRIG_AUTH_BEARER_TOKEN); start it with one."])
              : Object.keys(auth).length === 0 ? [DIAL_HOME_TERMINAL_TOKEN] : []),
            ...(setup.approver?.message ? [setup.approver.message.replace(/ No approval row was created\.$/, "")] : []),
          ];
          if (steps.length) {
            console.error(steps.length === 1 ? steps[0] : `Before this machine can link, ${steps.length} things on it:\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`);
            console.error(unspent);
            process.exitCode = 1; return;
          }
        }
        if (setup?.approverUnknown && !opts.json) console.error(`${setup.approverUnknown} Linking anyway: approve the code here when it shows.`);
        // The attempt identifies this link; client and daemon clocks need not agree.
        const started = await client.post<State>("/api/hosts/dial-home", { homeUrl: homeUrl.trim(), attempt: opts.attempt.trim(), ...(headersFile ? { headersFile } : {}) }, { headers: auth });
        if (started.status === 401) { console.error(DIAL_HOME_TERMINAL_TOKEN); console.error(unspent); process.exitCode = 1; return; }
        if (started.status !== 202) { console.error(started.data?.message ?? started.data?.error ?? `HTTP ${started.status}`); process.exitCode = 1; return; }
        // Follow it to its end: the person approves the code on this machine; the attempt expires after 10 minutes.
        let shownCode: string | null = null;
        const until = Date.now() + 11 * 60_000;
        for (;;) {
          const r = await client.get<State>("/api/hosts/dial-home");
          if (r.status !== 200) { console.error(`${r.data?.message ?? r.data?.error ?? `HTTP ${r.status}`}. Check rig host dial-home --status before trying again.`); process.exitCode = 1; return; }
          const st = r.data;
          // Only THIS attempt's linking is followed: another attempt linking meanwhile means this one ended (its outcome is lastLink's).
          if (st.state === "linking" && (st.attempt === undefined || st.attempt === opts.attempt.trim())) {
            if (st.code && st.code !== shownCode && !opts.json) { shownCode = st.code; console.log(say(st)); }
          } else {
            const outcome = st.lastLink?.attempt === opts.attempt.trim() ? st.lastLink.outcome : "unknown";
            // This attempt's outcome only: while another attempt is linking, the daemon's state is THAT attempt's (its code, its prompt), never
            // rendered as this one's (review of the follow-ups: an approved A printed B's code and invited approving it). JSON too.
            if (opts.json) console.log(JSON.stringify(st.state === "linking" ? { attempt: opts.attempt.trim(), outcome, lastLink: st.lastLink ?? null } : st));
            else if (outcome === "approved") console.log(st.state === "linking" ? "Approved. Another link attempt has started on this machine since; check rig host dial-home --status." : `Approved. ${say(st)}`);
            else console.error(outcome === "denied" ? "The pairing was denied on this machine. Nothing was handed over."
              : outcome === "expired" ? "The attempt expired before it was approved. Make a new one on the home machine."
              : outcome === "unknown" ? "This link's outcome isn't known. Check rig host dial-home --status before trying again."
              // The connection never opened: what answered instead, and that the link command wasn't used (nothing reached the home).
              : outcome === "unreached" && st.lastLink?.blocked ? dialBlockedWords(st.lastLink.home)
              : outcome === "unreached" && st.lastLink?.why
                ? `The link didn't start: ${st.lastLink.why}`
              : outcome === "not-opened" && st.lastLink?.why ? `The link didn't start: ${st.lastLink.why}`
              : st.lastLink?.attempt === opts.attempt.trim() && st.lastLink.why
                ? `The link didn't complete (${outcome}): this machine refused the pairing. ${st.lastLink.why} Then make a new link command on the home machine: this one was used.`
                : `The link didn't complete (${outcome}). If the attempt is still open on the home machine, try again; otherwise make a new one there.`);
            if (outcome !== "approved") process.exitCode = 1;
            return;
          }
          if (Date.now() > until) { console.error("Still waiting after 11 minutes; check rig host dial-home --status."); process.exitCode = 1; return; }
          await new Promise((res) => setTimeout(res, 1_500));
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // What approving hands over, said in the help (never a second prompt): the facts of today's pairing grant.
  const APPROVE_HELP = `
Approving hands this host's operator token to the requesting machine, when it next checks. OpenRig on that machine can then use
this host's operator-protected routes: read its rigs, agents, conversations and queue; act on queue items; and start, stop and
configure its rigs and agents. It can also send to its agents and open their terminals, unless this host runs with its own,
separate terminal token. The request's name and machine details are the requesting machine's own description, not a checked
identity; match the pairing code to the one shown where you asked. To end it, remove the entry on the requesting machine, or change
this host's operator token.`;
  for (const decision of ["approve", "deny"] as const) {
    cmd
      .command(decision)
      .description(decision === "approve"
        ? "Approve a pairing request made to this host: the requesting machine receives this host's token"
        : "Deny a pairing request made to this host: nothing is handed over")
      .argument("<request>", "The pairing code, or the request's approval row id")
      .option("--bearer <token>", "This daemon's operator bearer token (or set OPENRIG_AUTH_BEARER_TOKEN); pairing targets always have one")
      .option("--json", "JSON output")
      .addHelpText("after", decision === "approve" ? APPROVE_HELP : "")
      .action(async (request: string, opts: { bearer?: string; json?: boolean }) => {
        type Decided = { ok?: boolean; error?: string; message?: string; code?: string; requester?: string; by?: string };
        // The decision is gated by the operator bearer (OPENRIG_AUTH_BEARER_TOKEN), as rig queue resolve and rig mode are.
        let res: { status: number; data: Decided };
        try {
          res = await new DaemonClient().post<Decided>("/api/hosts/pair-decision", { request: request.trim(), decision },
            { headers: operatorAuthHeaders(opts.bearer) });
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }
        if (opts.json) console.log(JSON.stringify(res.data));
        if (res.status !== 200 || !res.data?.ok) {
          if (!opts.json) console.error(res.status === 401
            ? `This daemon refused the decision without its operator bearer token. Set OPENRIG_AUTH_BEARER_TOKEN to the token this daemon runs with, or pass --bearer <token>. Nothing was decided.`
            : res.data?.message ?? res.data?.error ?? `the pairing decision failed (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }
        if (opts.json) return;
        console.log(decision === "approve"
          ? `Approved pairing ${res.data.code} from ${JSON.stringify(res.data.requester)}, as ${res.data.by}. The requesting machine receives this host's token when it next checks.`
          : `Denied pairing ${res.data.code} from ${JSON.stringify(res.data.requester)}, as ${res.data.by}. Nothing was handed over.`);
      });
  }

  cmd
    .command("list")
    // OPR.0.4.6.MH1 QA fixback: the PRD/proof contract spells the verb
    // `rig host ls` (FR-3); `list` stays the canonical name, `ls` is the
    // contract-required alias (same action, same --json).
    .alias("ls")
    .description("List registered hosts w/ status + selected marker (config pointers only — never secret values)")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      const registryPath = defaultHostRegistryPath();
      if (!existsSync(registryPath)) {
        if (opts.json) {
          console.log(JSON.stringify([]));
          return;
        }
        console.log(`No hosts registered in ${registryPath}. Pair one from a single address: rig host pair <url> (advanced/manual path: rig host add --id <id> --transport <ssh|http> ...)`);
        return;
      }
      const loaded = loadHostRegistry(registryPath);
      if (!loaded.ok) {
        console.error(loaded.error);
        process.exitCode = 1;
        return;
      }
      // OPR.0.4.6.MH1 FR-1/FR-3: selected marker (local ConfigStore read —
      // env > file > default; zero daemon dependency) + a bounded status
      // probe per host (parallel; hard per-host timeout — never a hang).
      const selected = readSelectedHost();
      const probeDeps: DoctorDeps = doctorDepsOverride ?? defaultDoctorDeps();
      const statuses = await Promise.all(
        loaded.registry.hosts.map((h) => probeHostStatus(h, probeDeps.tcpProbe)),
      );
      // #3269: pull receivers list after the transport entries. They have no address, so they are never probed.
      const pullReceivers = loaded.registry.pullReceivers ?? [];
      // machines that dial in list after those. They have no address either; their status is their channel's, which only this
      // machine's daemon knows (connected / down / refused / never-connected), read from it with a short bound ("unknown" without it).
      const reverseHosts = loaded.registry.reverseHosts ?? [];
      const linkStates = new Map<string, string>();
      if (reverseHosts.length) {
        try {
          // The registry listed is this home's, so its channels' states come from this home's daemon, never one OPENRIG_URL names; down: unknown.
          const r = await new DaemonClient(homeDaemonUrl()).get<{ hosts?: Array<{ id: string; link?: { state?: string } }> }>("/api/hosts", { timeoutMs: 3_000 });
          for (const h of r.data?.hosts ?? []) if (h.link?.state) linkStates.set(h.id, h.link.state);
        } catch { /* the daemon isn't answering: "unknown" below */ }
      }
      if (opts.json) {
        // Entries as validated: bearer fields are NAMES by construction.
        // ADDITIVE ONLY (the shipped bare-array shape is a contract —
        // pre-MH1 consumers keep working): each row gains `selected` +
        // `status`; the scriptable selection pointer is the true row (or
        // `rig config get host.selected`).
        // Slice 14: `hostId` rides through the spread when present, but ABSENT-as-missing-key makes
        // "never learned this peer's identity" indistinguishable from a consumer that forgot to
        // look. Emit it explicitly as null so unbound is a value, not an absence. `learnedHostId`
        // (the Source-1 sidecar binding) and `idChanged` (a recorded contradiction) are additive keys.
        // A pull receiver row reads `transport: "pull"` and `status: "pull"`: no transport, never probed.
        const jsonBindings = loadHostBindings().bindings;
        const rows: Array<{ entry: RegistryEntry; transport: string; status: string }> = [
          ...loaded.registry.hosts.map((h, i) => ({ entry: h as RegistryEntry, transport: h.transport, status: statuses[i]! })),
          ...pullReceivers.map((p) => ({ entry: p as RegistryEntry, transport: "pull", status: "pull" })),
          ...reverseHosts.map((r) => ({ entry: r as RegistryEntry, transport: "reverse", status: linkStates.get(r.id) ?? "unknown" })),
        ];
        console.log(JSON.stringify(rows.map(({ entry: h, transport, status }) => ({
          ...h,
          transport,
          hostId: h.hostId ?? null,
          learnedHostId: jsonBindings[h.id]?.hostId ?? null,
          idChanged: Boolean(jsonBindings[h.id]?.conflict),
          selected: h.id === selected,
          status,
        }))));
        return;
      }
      if (loaded.registry.hosts.length === 0 && pullReceivers.length === 0 && reverseHosts.length === 0) {
        console.log(`No hosts registered in ${registryPath}. Pair one from a single address: rig host pair <url> (advanced/manual path: rig host add --id <id> --transport <ssh|http> ...)`);
        return;
      }
      // OPR.0.4.6.MH1 FR-4: the own-host name renders here when RENAMED;
      // unnamed (default "localhost") keeps today's output byte-identical
      // (the FR-4 zero-regression AC). Scriptable read: rig config get
      // host.name — the --json array stays registry rows only (shipped
      // bare-array contract).
      const ownName = readOwnHostName();
      if (ownName !== "localhost") {
        console.log(`This host: ${ownName}\n`);
      }
      const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
      const bindings = loadHostBindings().bindings;
      // #3269: the TRANSPORT column widens only when a queue-by-pull setting makes a cell longer, so a
      // registry without them prints exactly as before.
      const transportCells = loaded.registry.hosts.map(transportCell);
      const transportWidth = Math.max(10, ...transportCells.map((c) => c.length + 1));
      const tableRows = [
        ...loaded.registry.hosts.map((h, i) => ({ entry: h as RegistryEntry, transport: transportCells[i]!, target: hostDisplayTarget(h), status: statuses[i]!, auth: authPointer(h) })),
        ...pullReceivers.map((p) => ({ entry: p as RegistryEntry, transport: "pull", target: "-", status: "pull", auth: "-" })),
        ...reverseHosts.map((r) => ({ entry: r as RegistryEntry, transport: "reverse", target: "(dials in)", status: linkStates.get(r.id) ?? "unknown",
          auth: r.bearer_file ? `file:${r.bearer_file}` : r.bearer_env ? `env:${r.bearer_env}` : "-" })),
      ];
      console.log(`${pad("", 2)}${pad("ID", 20)} ${pad("HOST-ID", 18)} ${pad("TRANSPORT", transportWidth)} ${pad("TARGET", 30)} ${pad("STATUS", 12)} ${pad("AUTH", 24)} NOTES`);
      for (const row of tableRows) {
        const h = row.entry;
        const marker = h.id === selected ? "* " : "  ";
        // "unbound" is the whole point of the column: an operator can SEE which entries have never
        // learned their peer's self-id, instead of finding out when a cross-machine message fails.
        // Registry-declared hostId outranks the sidecar-learned binding; a recorded contradiction
        // flags the cell and prints its full story under the table (loud, never silent).
        const binding = bindings[h.id];
        const effectiveId = h.hostId ?? binding?.hostId ?? "unbound";
        const cell = binding?.conflict ? `${effectiveId} id-changed!` : effectiveId;
        console.log(`${marker}${pad(h.id, 20)} ${pad(cell, 18)} ${pad(row.transport, transportWidth)} ${pad(row.target, 30)} ${pad(row.status, 12)} ${pad(row.auth, 24)} ${h.notes ?? "—"}`);
      }
      for (const { entry: h } of tableRows) {
        const binding = bindings[h.id];
        if (binding?.conflict) console.log(`\n! ${describeBindingConflict(h.id, binding)}`);
      }
      if (selected !== "local") {
        console.log(`\nSelected host: ${selected} (return with: rig host select local)`);
      }
    });

  cmd
    .command("doctor")
    .description("Stepwise host verification (+ --posture for the product-factory-vps baseline)")
    .argument("<id>", "Registered host id")
    .option("--posture <profile>", `Run the posture baseline (only built-in profile: ${POSTURE_PROFILE_ID})`)
    .option("--public-addr <ip>", "Public address for the outside-vantage reachability probes (posture items 8-9)")
    .option("--json", "JSON output")
    .action(async (id: string, opts: { posture?: string; publicAddr?: string; json?: boolean }) => {
      const deps: DoctorDeps = doctorDepsOverride ?? defaultDoctorDeps();
      const loaded = loadHostRegistry();
      if (!loaded.ok) {
        printCommandError(loaded.error, loaded.missing ? "host_registry_not_found" : "host_registry_invalid", opts.json);
        return;
      }
      const resolved = resolveHost(loaded.registry, id);
      if (!resolved.ok) {
        // The DISTINCT "registry is wrong" error class.
        console.error(`registry: ${resolved.error}`);
        process.exitCode = 1;
        return;
      }
      if (opts.posture !== undefined && opts.posture !== POSTURE_PROFILE_ID) {
        console.error(`unknown posture profile '${opts.posture}'. The only built-in profile is: ${POSTURE_PROFILE_ID}`);
        process.exitCode = 1;
        return;
      }

      const rows = await doctorLegs(resolved.host, deps);
      if (opts.posture) {
        rows.push(...await postureCheck(resolved.host, deps, { publicAddr: opts.publicAddr }));
      }
      renderRows(rows, opts.json);
      if (rows.some((r) => r.status === "fail")) process.exitCode = 1;
      const unknowns = rows.filter((r) => r.status === "unknown").length;
      if (!opts.json && unknowns > 0) {
        console.log(`${unknowns} item${unknowns === 1 ? "" : "s"} UNKNOWN — unknown is not pass; see the fix lines to verify.`);
      }
    });

  return cmd;
}
