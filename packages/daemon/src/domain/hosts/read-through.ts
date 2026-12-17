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
// READ-ONLY IS ENFORCED HERE, AT THE EDGE (FR-7, arch R2): a non-GET
// request carrying a remote host envelope, or a GET outside the named
// allowlist below, is REFUSED with a structured error naming the MH-3
// boundary and is NEVER forwarded. The UI hiding mutation affordances is
// necessary but not the enforcement.
//
// local / absent host param short-circuits to the existing handler before
// any of this logic runs — the local path is unchanged by construction
// (FR-2 zero-regression negative).

import type { Context, Next } from "hono";
import { getSelfHostId, resolvesToLocalHost } from "./fanout-contract.js";
import { loadHostRegistry, resolveHost } from "./hosts-registry-reader.js";
import { remoteRawRequest } from "./remote-daemon-http.js";
import { authBearerTokenMiddleware } from "../../middleware/auth-bearer-token.js";

// The 5s single-host READ deadline class (matches the shipped aggregate
// read class in attention-aggregator.ts; deadline is a REQUIRED arg on the
// transport by arch ruling — named here, passed explicitly at the call).
export const READ_THROUGH_TIMEOUT_MS = 5_000;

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
// /api/files/write (a write: the METHOD tooth refuses every non-GET) and
// /api/files/asset (binary bytes — the raw transport is text-only by design);
// the other /api/files/* reads cross (below), each answered by the origin's own
// allowlist and path checks; /api/slices/:name/proof-asset/*
// (binary — the raw transport is text-only by design);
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
  "/api/queue/open-human-updates",
  // A paired machine's queue: the selected seat's list and one of its rows. An action on a listed row keeps
  // its host through the mission-control forward.
  "/api/queue/list",
  "/api/queue/commit-transitions",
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
  // A paired machine's shared folders, read only: its roots, a folder's entries
  // and a text file. The origin stays the authority — its own
  // OPENRIG_FILES_ALLOWLIST and path checks answer each read, verbatim (no
  // roots configured is its own empty list and hint). Writes and raw bytes
  // stay local: see DELIBERATE EXCLUSIONS above.
  "/api/files/roots",
  "/api/files/list",
  "/api/files/read",
] as const;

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
  "acting on a remote host is the MH-3 routing lane; the MH-2 read-through forwards allowlisted GET reads only";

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

    if (c.req.method !== "GET") {
      // FR-7 tooth 1: a mutating request never crosses the edge.
      return c.json(
        { error: "cross_host_write_refused", boundary: "MH-3", hostId, method: c.req.method, path, message: MH3_BOUNDARY_MESSAGE },
        405,
      );
    }
    if (!isReadThroughPath(path)) {
      // FR-7 tooth 2: reads outside the named closed set never cross either.
      return c.json(
        { error: "read_through_path_not_allowed", boundary: "MH-3", hostId, path, message: MH3_BOUNDARY_MESSAGE },
        403,
      );
    }

    // The allowlist reads a path without its empty segments (isReadThroughPath). The credential check and the dial read that
    // same path, so a doubled or trailing slash names the same read, under the same guard.
    const canonical = `/${path.split("/").filter((s) => s !== "").join("/")}`;
    if (TERMINAL_CLASS_READS.some((shape) => shape.test(canonical))) {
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
    const fail = (detail: string, failureClass: string, remoteStatus?: number) =>
      c.json({ error: "remote_read_failed", hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail }, 502);

    const reg = registryLoader();
    if (!reg.ok) return fail(reg.error, "registry");
    const resolved = resolveHost(reg.registry, hostId);
    if (!resolved.ok) return fail(resolved.error, "unknown-host");
    if (resolved.host.transport !== "http") {
      return fail(`host '${hostId}' is SSH-declared; the read-through requires an http-transport registry entry (url; bearer optional)`, "unsupported-transport");
    }

    // Arch P2 leg 2: STRIP IS TOTAL — the forwarded request carries no host
    // param in any form, so the origin never sees the envelope and a
    // forwarded request structurally cannot re-forward. Every OTHER query
    // param rides through untouched (e.g. the slices filter).
    const url = new URL(c.req.url);
    url.searchParams.delete("host");
    const forwardPath = `${canonical}${url.searchParams.size > 0 ? `?${url.searchParams.toString()}` : ""}`;

    const res = await remoteRawRequest(resolved.host, forwardPath, {
      timeoutMs: READ_THROUGH_TIMEOUT_MS,
      fetchImpl,
      passHeaders: READ_THROUGH_RESPONSE_HEADERS,
    });
    if (res.ok) {
      // Arch P3: the origin ANSWERED — its status/content-type/body ARE the
      // answer, passed through untouched (its own 404/500 included), with the
      // named page-marker headers. Edge taxonomy errors below are only for the
      // forward itself failing.
      return c.body(res.bodyText, res.status as never, { ...res.headers, "Content-Type": res.contentType });
    }
    switch (res.kind) {
      case "bearer":
        return fail(res.detail, "auth-failed");
      case "timeout":
        return fail(
          res.phase === "body"
            ? `remote read timed out: response headers arrived (HTTP ${res.status}) but the body never completed`
            : `remote read timed out after ${READ_THROUGH_TIMEOUT_MS}ms`,
          "unreachable",
          res.status,
        );
      case "network":
        return fail(res.detail, "unreachable");
    }
  };
}
