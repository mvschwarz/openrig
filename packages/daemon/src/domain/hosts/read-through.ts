// OPR.0.4.6.MH2 FR-2 + FR-7 — the general single-host READ-THROUGH.
//
// The read twin of the shipped forward-then-strip write pattern
// (routes/mission-control.ts remote-forward leg): the browser stays
// same-origin against the LOCAL daemon; a `?host=<id>` query param is the
// out-of-band host envelope (MH-1 BR-1 rail — host never rides in a path or
// session identity). The daemon edge consumes the envelope: resolve the
// registry, forward the SAME path (envelope stripped) to the origin daemon
// over the shared bearer transport, and return the origin's response
// VERBATIM — status + content-type + body untouched (arch P3). Origin
// shapes stay the law: no AggregatedPayload wrapping on single-host reads.
//
// THE EDGE DECIDES WHAT CROSSES (FR-7, arch R2): a GET outside the named
// allowlist below, or a non-GET other than the named shared-folder save
// (READ_THROUGH_WRITES), is REFUSED with a structured error naming the MH-3
// boundary and is NEVER forwarded. The UI hiding mutation affordances is
// necessary but not the enforcement.
//
// The one write that crosses is a save to a paired machine's shared folder: admission to the network is the lock, and
// the files' machine stays the authority (its own roots, path checks, conflict answer and history). The save carries
// the person (`x-openrig-by`, unchanged) and this daemon's relay stamp, as the mission-control forward does for an
// actor; the origin records both as claims, never as verified.
//
// An ssh-registered host gets two of these reads, over ssh (SSH_READ_THROUGH_ALLOWLIST), and only their named fields
// come back (ssh-read-fields.ts): these are the exception to "verbatim".
//
// local / absent host param short-circuits to the existing handler before
// any of this logic runs — the local path is unchanged by construction
// (FR-2 zero-regression negative).

import type { Context, Next } from "hono";
import { getSelfHostId, resolvesToLocalHost } from "./fanout-contract.js";
import { loadHostRegistry, resolveHost } from "./hosts-registry-reader.js";
import { remoteRawRequest, requestNeverConnected, type RemoteRawBytesResult, type RemoteRawResult } from "./remote-daemon-http.js";
import { SSH_REMOTE_DAEMON_URL, sshDaemonFetch, type SshSpawn } from "./ssh-daemon-fetch.js";
import { filterSshRead } from "./ssh-read-fields.js";
import { authBearerTokenMiddleware } from "../../middleware/auth-bearer-token.js";
import { BY_HEADER, resolveActorWithDeferral, transportSenderSession } from "../../routes/require-sender-identity.js";

// The 5s single-host READ deadline class (matches the shipped aggregate
// read class in attention-aggregator.ts; deadline is a REQUIRED arg on the
// transport by arch ruling — named here, passed explicitly at the call).
export const READ_THROUGH_TIMEOUT_MS = 5_000;
/** A forwarded save: the remote-action class (mission-control's 10 s), since the origin may commit to its history. */
export const READ_THROUGH_WRITE_TIMEOUT_MS = 10_000;
/** A file's raw bytes (an image or a recording): whole files, so a longer deadline than a JSON read. */
export const READ_THROUGH_ASSET_TIMEOUT_MS = 30_000;
/** A file's history (its versions, or an earlier version): the origin may first ask its Studio for its folders (2 s), then
 *  read the history from it (5 s), so a forward allows both and the origin's own answer gets back first. */
export const READ_THROUGH_HISTORY_TIMEOUT_MS = 10_000;
/** An agent's native conversation record (generation-record and its variants): one read ships up to 8 MiB of record, so on a slow
 *  link between machines it needs the asset class's longer deadline rather than the 5 s JSON read class. */
export const READ_THROUGH_RECORD_TIMEOUT_MS = 30_000;
/** Statuses an answer may not carry a body with. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** The non-GET requests that cross the edge: a save to a paired machine's shared folder. Everything else stays local. */
export const READ_THROUGH_WRITES = ["/api/files/write"] as const;

// THE NAMED CLOSED ALLOWLIST (arch P1). One exported constant; additions
// are deliberate cross-review extensions, never drive-by edits — flag arch.
// Grammar: `:seg` matches exactly one non-empty path segment; a trailing
// `/*` matches one-or-more tail segments. v1 = the MVP read screens
// (topology / project / library / dashboard-ps) exactly.
//
// Queue reads: a paired seat's list, one row, and scoped commit transitions.
// The other single-segment queue GETs share the row's one-segment shape, so
// READ_THROUGH_EXCLUDED names them and they stay refused (live streams,
// identity and the operator views). GET /api/queue/attention-aggregate
// bypasses this middleware because its handler selects its host.
//
// DELIBERATE EXCLUSIONS (recorded, not oversights): the queue GETs named in
// READ_THROUGH_EXCLUDED, and deeper queue reads (transitions, lineage,
// inbox/outbox, staged pulls);
// the /api/files/* reads cross (below), each answered by the origin's own
// allowlist and path checks, and the save crosses as READ_THROUGH_WRITES;
// /api/slices/:name/proof-asset/*
// (binary — not part of the shared-folder surface);
// /api/specs/library/active-lens (a local operator preference with write
// verbs — its literal segment cannot match `:id/review`'s shape).
// NUANCE (pinned by test): the slices REFRESH write is excluded by the
// METHOD tooth, not by path shape — `:name` matches the literal "refresh",
// so a GET there forwards and the origin resolves it as a slice named
// "refresh" (its own 404, verbatim); the POST can never cross the edge.
export const READ_THROUGH_ALLOWLIST = [
  "/api/rigs/summary",
  "/api/rigs/nodes",
  "/api/rigs/:rigId/graph",
  "/api/rigs/:rigId/nodes",
  // OPR.0.4.6.MH2 rev1-r2 B2 + arch ruling (qitem-…c5402960): seat detail
  // is the LEAF of the FR-2 hierarchy — same read class as its /nodes
  // sibling. STRICT SEGMENT-SHAPE match only (the arch tooth): the deeper
  // ACTION routes under this prefix (…/:logicalId/focus, …/open-cmux)
  // must stay REFUSED — pinned by named negatives.
  "/api/rigs/:rigId/nodes/:logicalId",
  "/api/ps",
  // A paired machine's CPU, memory and storage: the measurements `rig ps --resources --host` already reads.
  "/api/ps/resources",
  "/api/slices",
  "/api/slices/:name",
  "/api/slices/:name/doc/*",
  "/api/missions/:missionId",
  "/api/specs/library",
  "/api/specs/library/:id/review",
  // #3093 fleet Projects read-view: a fleet slice row's DETAIL and action
  // target keep its origin host — the detail read crosses the edge with the
  // same GET discipline as the reads above (origin shape stays the law).
  "/api/scopes/slice",
  // A fleet Studio showing a paired machine's mission: its slice list (stage, proof, and the resolved SDLC selection
  // when asked), a slice's PROGRESS narrative, and the mission's execution view. Exact shapes only: the fleet list
  // (/api/scopes/fleet, aggregated daemon-side), other views and the views' streams stay local.
  "/api/scopes",
  "/api/scopes/narrative",
  "/api/views/execution",
  "/api/queue/open-human-updates",
  // A paired machine's queue: the selected seat's list and one of its rows. An action on a listed row keeps
  // its host through the mission-control forward.
  "/api/queue/list",
  "/api/queue/commit-transitions",
  // A paired machine's medians and team activity (Live's "what's usual"), read the way its queue list is.
  "/api/queue/usual",
  "/api/queue/:qitemId",
  // Talk: a paired seat's answer is its terminal transcript, read on its own machine (the read `rig transcript --host`
  // already makes). Only the tail: the grep sibling stays local.
  "/api/transcripts/:session/tail",
  // A paired seat's earlier conversations: its native sessions, and one earlier
  // session's raw record. The record is terminal-class, so the forwarding entry keeps its terminal guard (below).
  "/api/rigs/:rigId/nodes/:logicalId/native-sessions",
  "/api/sessions/:sessionName/generation-record-session",
  // A paired seat's current conversation, read the way its own machine's Conversation reads it: the plain record names the
  // bound conversation (its native id, runtime and generation), and the expected-identity record is read only while that
  // conversation is still the seat's. The seat's own machine checks the identity. Both are terminal-class too.
  "/api/sessions/:sessionName/generation-record",
  "/api/sessions/:sessionName/generation-record-expected",
  // A paired machine's shared folders: its roots, a folder's entries, a text
  // file (and an earlier version of it, `read?rev=`), a file's versions and its
  // raw bytes. The origin stays the authority — its own OPENRIG_FILES_ALLOWLIST
  // and path checks answer each read, verbatim (no roots configured is its own
  // empty list and hint). The save is READ_THROUGH_WRITES.
  "/api/files/roots",
  "/api/files/list",
  "/api/files/read",
  "/api/files/versions",
  "/api/files/asset",
] as const;

/** The reads that also cross to an ssh-registered host: its rigs and a rig's seats, what the topology view lists. They go
 *  over ssh to that machine's loopback daemon (ssh-daemon-fetch.ts) and are cut to the fields
 *  that view draws (ssh-read-fields.ts). Everything else still needs an http entry. */
export const SSH_READ_THROUGH_ALLOWLIST: readonly string[] = ["/api/rigs/summary", "/api/rigs/:rigId/nodes"];

/** Allowlisted reads that serve raw native records: terminal-class at their route, so forwarding them needs the same
 *  terminal credential here, before anything is dialed (this edge runs before the route table and its guard). */
const TERMINAL_CLASS_READS = [/^\/api\/sessions\/[^/]+\/generation-record(-session|-expected)?$/];

/** Exact paths an allowlist pattern's `:seg` would otherwise match: the queue router's other single-segment GETs. A
 *  test reads the router's source so a new one can't forward by accident. */
export const READ_THROUGH_EXCLUDED = [
  "/api/queue/whoami",
  "/api/queue/attention-aggregate",
  "/api/queue/human-updates",
  "/api/queue/overdue",
  "/api/queue/hosted-members",
  "/api/queue/undelivered",
  "/api/queue/recent-transitions",
  "/api/queue/watch",
  "/api/queue/sse",
  // A seat's own inbox wait: a long poll on its own machine, and its check-in counts only for the seat reading itself.
  "/api/queue/wait",
] as const;

/** Origin response headers a forwarded read keeps: the queue list's page marker (the limit applied, and whether more
 *  rows matched), which the CLI and MCP read to say a list was cut. */
export const READ_THROUGH_RESPONSE_HEADERS = ["X-OpenRig-Limit", "X-OpenRig-Truncated"] as const;
/** A file's raw bytes also keep the origin's range answer, so a media player can seek (206 + Content-Range). */
const ASSET_RESPONSE_HEADERS = [...READ_THROUGH_RESPONSE_HEADERS, "Content-Range", "Accept-Ranges"] as const;
const ASSET_PATH = "/api/files/asset";

export function isReadThroughWrite(method: string, path: string): boolean {
  return method === "POST" && (READ_THROUGH_WRITES as readonly string[]).includes(path);
}

function isSshReadThroughPath(path: string): boolean {
  return isReadThroughPath(path) && SSH_READ_THROUGH_ALLOWLIST.some((pattern) =>
    new RegExp(`^${pattern.replace(/:[^/]+/g, "[^/]+")}$`).test(path));
}

export function isReadThroughPath(path: string): boolean {
  const parts = path.split("/").filter((s) => s !== "");
  if ((READ_THROUGH_EXCLUDED as readonly string[]).includes(`/${parts.join("/")}`)) return false;
  return READ_THROUGH_ALLOWLIST.some((pattern) => {
    const pat = pattern.split("/").filter((s) => s !== "");
    const tailWild = pat[pat.length - 1] === "*";
    const fixed = tailWild ? pat.slice(0, -1) : pat;
    if (tailWild ? parts.length <= fixed.length : parts.length !== fixed.length) return false;
    return fixed.every((seg, i) => (seg.startsWith(":") ? parts[i] !== "" : seg === parts[i]));
  });
}

const MH3_BOUNDARY_MESSAGE =
  "acting on a remote host is the MH-3 routing lane; the MH-2 read-through forwards allowlisted GET reads and a shared-folder save only";

/** The param-intercept middleware (arch E2 ruling). Mounted on /api/* ahead
 *  of the route table; consumes the `?host=` envelope for remote reads and
 *  passes everything else through untouched. */
export function hostReadThrough() {
  return async (c: Context, next: Next) => {
    // This handler selects its target before aggregation. Raw forwarding would
    // strip host and make the origin aggregate its subscriptions instead.
    if (c.req.method === "GET" && c.req.path === "/api/queue/attention-aggregate") return next();
    // A terminal socket on a registered machine: its handler relays to that machine's own terminal socket
    // (remote-terminal.ts). Only the upgrade: a plain GET on a terminal path with a remote host stays refused below.
    if (c.req.method === "GET" && /^\/api\/terminal\/[^/]+$/.test(c.req.path)
      && c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
    // A picture for a registered machine's seat (routes/terminal-ws.ts): its two image handlers forward to that machine's own image route with
    // this daemon's credential for it, behind this daemon's terminal guard, as the terminal socket above relays. Only these two shapes.
    if ((c.req.method === "POST" && /^\/api\/terminal\/[^/]+\/image$/.test(c.req.path))
      || (c.req.method === "GET" && /^\/api\/terminal\/[^/]+\/image\/[^/]+$/.test(c.req.path))) return next();
    const hostParam = c.req.query("host");
    // local / absent host param short-circuits to the existing handler. 51-09
    // incr 2: the daemon's OWN self-host id resolves home too (a distinct
    // spelling from the 'local' sentinel, not an overload) — so a read
    // addressed to this host's own id is served locally, never dialed out.
    if (hostParam === undefined || resolvesToLocalHost(hostParam, getSelfHostId())) {
      return next();
    }
    const hostId = hostParam;
    const path = c.req.path;
    const write = isReadThroughWrite(c.req.method, path);

    if (c.req.method !== "GET" && !write) {
      // FR-7 tooth 1: a mutating request never crosses the edge, except the named shared-folder save.
      return c.json(
        { error: "cross_host_write_refused", boundary: "MH-3", hostId, method: c.req.method, path, message: MH3_BOUNDARY_MESSAGE },
        405,
      );
    }
    if (!write && !isReadThroughPath(path)) {
      // FR-7 tooth 2: reads outside the named closed set never cross either.
      return c.json(
        { error: "read_through_path_not_allowed", boundary: "MH-3", hostId, path, message: MH3_BOUNDARY_MESSAGE },
        403,
      );
    }

    if (TERMINAL_CLASS_READS.some((shape) => shape.test(path))) {
      let admitted = false;
      const refused = await authBearerTokenMiddleware({
        expectedToken: (c.get("terminalBearerToken" as never) as string | null | undefined) ?? null, diagnosticContext: "terminal",
      })(c, async () => { admitted = true; });
      if (!admitted) return refused ?? c.json({ error: "unauthorized" }, 401);
    }

    // Arch P2 leg 1: registry-validated BEFORE any dial — an unknown id is a
    // structured error, never a blind network attempt. Same injected-loader
    // seam as the write twin (tests swap it; production reads the registry).
    const registryLoader =
      (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const fetchImpl = c.get("remoteFetchImpl" as never) as typeof fetch | undefined;
    // A save that never left this daemon is "not sent"; one that may have reached the origin is "indeterminate" and is
    // never reported as not saved. Reads keep their one failure shape.
    const fail = (detail: string, failureClass: string, remoteStatus?: number, outcome: "not_sent" | "indeterminate" = "not_sent") =>
      c.json(write
        ? { error: outcome === "indeterminate" ? "remote_write_indeterminate" : "remote_write_failed", hostId, failureClass, outcome,
            ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail,
            message: outcome === "indeterminate"
              ? `The save was sent to '${hostId}' but no answer came back, so whether it was saved is unknown. Read the file again before saving again.`
              : `The save didn't reach '${hostId}', so nothing was saved there.` }
        : { error: "remote_read_failed", hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail }, 502);

    const reg = registryLoader();
    if (!reg.ok) return fail(reg.error, "registry");
    const resolved = resolveHost(reg.registry, hostId);
    if (!resolved.ok) return fail(resolved.error, "unknown-host");
    let host = resolved.host.transport === "http" ? resolved.host : undefined;
    let sshFetch: typeof fetch | undefined;
    if (resolved.host.transport === "ssh" && !write && isSshReadThroughPath(path)) {
      host = { id: resolved.host.id, transport: "http", url: SSH_REMOTE_DAEMON_URL };
      sshFetch = sshDaemonFetch(resolved.host, c.get("sshSpawnImpl" as never) as SshSpawn | undefined);
    }
    if (!host) {
      return fail(`host '${hostId}' is SSH-declared; this ${write ? "save" : "read"} requires an http-transport registry entry (url; bearer optional)`, "unsupported-transport");
    }

    // Arch P2 leg 2: STRIP IS TOTAL — the forwarded request carries no host
    // param in any form, so the origin never sees the envelope and a
    // forwarded request structurally cannot re-forward. Every OTHER query
    // param rides through untouched (e.g. the slices filter).
    const url = new URL(c.req.url);
    url.searchParams.delete("host");
    const forwardPath = `${path}${url.searchParams.size > 0 ? `?${url.searchParams.toString()}` : ""}`;

    const asset = path === ASSET_PATH;
    const range = asset ? c.req.header("range") : undefined;
    const history = path === "/api/files/versions" || (path === "/api/files/read" && !!url.searchParams.get("rev"));
    const record = TERMINAL_CLASS_READS.some((shape) => shape.test(path));
    const timeoutMs = write ? READ_THROUGH_WRITE_TIMEOUT_MS : asset ? READ_THROUGH_ASSET_TIMEOUT_MS
      : record ? READ_THROUGH_RECORD_TIMEOUT_MS : history ? READ_THROUGH_HISTORY_TIMEOUT_MS : READ_THROUGH_TIMEOUT_MS;
    const common = { timeoutMs, fetchImpl: sshFetch ?? fetchImpl, passHeaders: asset ? ASSET_RESPONSE_HEADERS : READ_THROUGH_RESPONSE_HEADERS };
    const res: RemoteRawResult | RemoteRawBytesResult = write
      ? await remoteRawRequest(host, forwardPath, { ...common, method: "POST", ...await forwardedSave(c) })
      : asset
        ? await remoteRawRequest(host, forwardPath, { ...common, as: "bytes", ...(range ? { headers: { Range: range } } : {}) })
        : await remoteRawRequest(host, forwardPath, common);
    if (res.ok && sshFetch) {
      // Nothing of an ssh host's own headers or body crosses: the named fields of a 200, and otherwise only the status.
      if (NULL_BODY_STATUSES.has(res.status)) return c.body(null, res.status as never);
      if (res.status !== 200) {
        return c.json({ error: "remote_read_failed", hostId, failureClass: "remote-error", remoteStatus: res.status }, res.status as never);
      }
      const rows = "bodyText" in res ? filterSshRead(path, res.bodyText) : null;
      return rows ? c.json(rows) : fail("the remote daemon's answer wasn't a list this view reads", "bad-answer", res.status);
    }
    if (res.ok) {
      // Arch P3: the origin ANSWERED — its status/content-type/body ARE the
      // answer, passed through untouched (its own 404/409/500 included), with the
      // named headers. Edge taxonomy errors below are only for the
      // forward itself failing.
      const headers = { ...res.headers, "Content-Type": res.contentType };
      if (NULL_BODY_STATUSES.has(res.status)) return c.body(null, res.status as never, headers);
      return c.body("bodyBytes" in res ? res.bodyBytes : res.bodyText, res.status as never, headers);
    }
    const verb = write ? "save" : "read";
    if (sshFetch && res.kind === "network") {
      // The transport's error carries ssh's stderr, which can hold a server's banner and local paths: log it here only.
      console.warn(`[read-through] ssh read of host '${hostId}' failed: ${res.detail}`);
      return fail(sshFailureDetail(res.detail), "unreachable");
    }
    switch (res.kind) {
      case "bearer":
        return fail(res.detail, "auth-failed");
      case "timeout":
        return fail(
          res.phase === "body"
            ? `remote ${verb} timed out: response headers arrived (HTTP ${res.status}) but the body never completed`
            : `remote ${verb} timed out after ${timeoutMs}ms`,
          "unreachable",
          res.status,
          "indeterminate",
        );
      case "network":
        return fail(res.detail, "unreachable", undefined, requestNeverConnected(res) ? "not_sent" : "indeterminate");
    }
  };
}

/** What an ssh failure says to the caller: one of our own sentences, never ssh's text. */
function sshFailureDetail(stderr: string): string {
  if (stderr.includes("Permission denied")) return "ssh authentication was refused";
  if (stderr.includes("Host key verification failed")) return "ssh did not accept the host key";
  return "ssh did not complete the read";
}

/** The forwarded save: its body as sent, the person (`x-openrig-by`) unchanged, and this daemon's relay stamp. When the
 *  request names an actor (the session header, or a body `actor`), it is re-stamped as the mission-control forward does:
 *  the origin derives the stamped actor with this hop's provenance, and the body claim is dropped. When it names none,
 *  nothing is refused here: the origin decides, as it does for a local save. */
async function forwardedSave(c: Context): Promise<{ body: string; headers: Record<string, string> }> {
  let body = await c.req.text();
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-OpenRig-Relay": getSelfHostId() ?? "unknown" };
  const by = c.req.header(BY_HEADER);
  if (by !== undefined) headers[BY_HEADER] = by;
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(body);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { /* not JSON: forwarded as sent, and the origin answers it */ }
  const claim = typeof parsed?.actor === "string" ? parsed.actor : undefined;
  if (transportSenderSession(c) || claim?.trim()) {
    const identity = resolveActorWithDeferral(c, { verb: "files write", bodyClaim: claim });
    if (identity.ok) {
      headers["X-OpenRig-Session"] = identity.session;
      // transport:v1 here becomes relay:v1 at the origin; claimed:v1 stays claimed (resolveRecordedProvenance).
      headers["X-OpenRig-Provenance"] = identity.provenance;
      if (parsed && "actor" in parsed) {
        const { actor: _claim, ...rest } = parsed;
        body = JSON.stringify(rest);
      }
    }
  }
  return { body, headers };
}
