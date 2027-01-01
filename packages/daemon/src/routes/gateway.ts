// S10 — gateway subsystem admin routes. The relay's enable/disable semantics survive the
// cutover with their locked rules intact, re-homed to the daemon (which owns the queue and the
// durable seen-state now):
//   POST /api/gateway/slack/enable  — seed the CURRENT alert backlog as history (slice-11 item
//     9: enabling over a backlog replays NOTHING; only alerts created after this point deliver),
//     flip config enabled=true, then RESTART the subsystem so the wire rebuilds from the new
//     config. Returns the honest online-status line.
//   POST /api/gateway/slack/disable — flip enabled=false and restart (the wire becomes inert).

import { connectionsProjection } from "../domain/gateway/connections-projection.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import path from "node:path";
import type { QueueRepository } from "../domain/queue-repository.js";
import { loadConfig, readConfig, saveConfig, type SlackConnectorConfig } from "../domain/gateway/slack/config.js";
import { SeenStore } from "../domain/gateway/slack/state-store.js";
import { makeQueuePorts, seedBacklogAsHistory } from "../domain/gateway/slack/queue-access.js";
import { postOpenAsks } from "../domain/gateway/slack/open-asks.js";
import { DispatchBuffer } from "../domain/gateway/dispatch-buffer.js";
import { OPENRIG_HOME, getOpenRigHome } from "../openrig-compat.js";
import { cantReadRegistry, loadHumanRegistry, type LoadResult } from "../domain/gateway/human-registry.js";
import { readPersonNotes, undoPersonNotes, writePersonNotes } from "../domain/gateway/person-notes.js";
import { personSignals } from "../domain/gateway/person-signals.js";
import { participantsJsonView, sharedChannelAddresses } from "../domain/gateway/participants.js";
import { resolvePrimaryRelayBinding, type RelayPayloadCarry } from "../domain/gateway/relay-outbound.js";
import { resolveSecret } from "../domain/gateway/slack/secrets.js";
import { resolveHumanDeliveryReadiness, type HumanDeliveryReadiness } from "../domain/gateway/human-readiness.js";
import { textRouteReadiness } from "../domain/gateway/text-route-readiness.js";
import {
  RELAY_INBOUND_MAX_BODY_BYTES,
  isDirectLoopbackPeer,
  type RelayInboundHandler,
} from "../domain/gateway/relay-inbound.js";
import { requireSenderIdentity } from "./require-sender-identity.js";
import { runChannelOperation } from "../domain/gateway/channel-operations.js";
import { buildSlackAppManifest } from "../domain/gateway/slack/manifest.js";
import { listPublicChannels, listUsers, type FetchImpl } from "../domain/gateway/slack/slack-api.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import type Database from "better-sqlite3";
import { HumanQuietStore, QuietWindowError, parseDailyRule, resolveUntil } from "../domain/gateway/human-quiet-windows.js";
import { HumanModeService, ModeError, registryAvailability, type QuietRule } from "../domain/gateway/human-operating-modes.js";
import { modeAccount } from "../domain/gateway/human-mode-account.js";
import { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { armModeScheduledEnd } from "../domain/policies/mode-scheduled-end.js";

/** The person registry as a route that answers 503 for one it can't use reads it. A read that fails (a fragments folder
 *  or projection that's there but can't be read) throws, as the queue needs; here it's a registry that can't be read,
 *  answered with the path and the fix like any other, never an unhandled error. */
function readRegistry(home: string): LoadResult {
  try { return loadHumanRegistry(home); } catch (err) { return { ok: false, error: cantReadRegistry(err) }; }
}

interface SubsystemHandle {
  restart: () => void;
  status: () => Record<string, unknown>;
  dispatch?: (op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }) => { ok: true; decisionId: string } | { ok: false; error: string };
  connectorStatus?: () => Record<string, unknown>;
  acceptForwarded?: (env: unknown) => Promise<{ status: string; reason?: string } | null>;
  releaseOutboundKey?: (key: string) => void;
}

/** A notes or signals request for someone the registry doesn't have, in words the CLI prints as they are. */
const notFoundWords = (entityId: string) => `"${entityId}" isn't a person here. See who is with: rig gateway human list`;

/** The saved Slack config for a write, or a refusal that says what's wrong with the file. */
function loadSlackConfig(c: Context, home: string): SlackConnectorConfig {
  try {
    return loadConfig(home);
  } catch (e) {
    throw new HTTPException(503, { res: c.json({ error: "slack_config_unreadable", message: (e as Error).message }, 503) });
  }
}

export function gatewayRoutes(opts: {
  home?: string;
  readiness?: (entityId: string, gatewayState: string) => Promise<HumanDeliveryReadiness | null>;
  /** The daemon's auth bearer (OPENRIG_AUTH_BEARER_TOKEN, the one `rig host pair` issues); a relay from a
   *  shared app's hub must carry it. Null: no bearer configured, so the route trusts the bind (loopback or tailnet). */
  relayBearerToken?: string | null;
  /** Concrete local relay inbound handler (`POST /api/gateway/relay/inbound`). */
  relayInboundHandler?: RelayInboundHandler;
  /** The clock quiet hours are resolved against (tests inject one). */
  now?: () => Date;
  /** The Slack directory reads' fetch and secret environment (tests inject both). */
  slack?: { fetchImpl?: FetchImpl; env?: NodeJS.ProcessEnv };
} = {}): Hono {
  const app = new Hono();
  const requireLoopbackPeer: MiddlewareHandler = async (c, next) => {
    const remoteAddress = (
      c.env as { incoming?: { socket?: { remoteAddress?: string | null } } } | undefined
    )?.incoming?.socket?.remoteAddress;
    if (!isDirectLoopbackPeer(remoteAddress)) {
      return c.json(
        {
          error: "loopback_peer_required",
          message: "Relay requests must originate from a direct local loopback TCP peer.",
        },
        403,
      );
    }
    return next();
  };
  const resolveRelayHandler = (c: { get: (key: never) => unknown }): RelayInboundHandler | undefined =>
    opts.relayInboundHandler ?? (c.get("relayInboundHandler" as never) as RelayInboundHandler | undefined);

  app.post(
    "/relay/inbound",
    requireLoopbackPeer,
    bodyLimit({
      maxSize: RELAY_INBOUND_MAX_BODY_BYTES,
      onError: (c) =>
        c.json(
          {
            error: "payload_too_large",
            message: `relay inbound payload exceeds ${RELAY_INBOUND_MAX_BODY_BYTES} bytes`,
          },
          413,
        ),
    }),
    async (c) => {
      const handler = resolveRelayHandler(c);
      if (!handler) {
        return c.json(
          {
            error: "relay_inbound_unavailable",
            message: "Relay inbound handler is not configured on this daemon.",
          },
          503,
        );
      }

      const rawBody = await c.req.text();
      const result = await handler.handle({
        authorizationHeader: c.req.header("Authorization") ?? c.req.header("authorization"),
        rawBody,
      });
      return c.json(result.body, result.status as never);
    },
  );

  // A text bridge saw a person's join phrase from their phone (text-routes.ts): record the join, get the test text.
  app.post(
    "/relay/text-route/joined",
    requireLoopbackPeer,
    bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: "payload_too_large", message: "text route join payload exceeds 4096 bytes" }, 413) }),
    async (c) => {
      const handler = resolveRelayHandler(c);
      if (!handler?.textRouteJoined) {
        return c.json({ error: "relay_inbound_unavailable", message: "Relay inbound handler is not configured on this daemon." }, 503);
      }
      const result = await handler.textRouteJoined({
        authorizationHeader: c.req.header("Authorization") ?? c.req.header("authorization"),
        rawBody: await c.req.text(),
      });
      return c.json(result.body, result.status as never);
    },
  );

  app.get("/relay/outbox", requireLoopbackPeer, async (c) => {
    const handler = resolveRelayHandler(c);
    if (!handler?.listOutbox) {
      return c.json({ error: "relay_outbox_unavailable", message: "Relay outbox handler is not configured on this daemon." }, 503);
    }
    const result = await handler.listOutbox({
      authorizationHeader: c.req.header("Authorization") ?? c.req.header("authorization"),
      limitParam: c.req.query("limit"),
    });
    return c.json(result.body, result.status as never);
  });

  app.post(
    "/relay/outbox/ack",
    requireLoopbackPeer,
    bodyLimit({
      maxSize: RELAY_INBOUND_MAX_BODY_BYTES,
      onError: (c) =>
        c.json({ error: "payload_too_large", message: `relay outbox ack payload exceeds ${RELAY_INBOUND_MAX_BODY_BYTES} bytes` }, 413),
    }),
    async (c) => {
      const handler = resolveRelayHandler(c);
      if (!handler?.ackOutbox) {
        return c.json({ error: "relay_outbox_unavailable", message: "Relay outbox handler is not configured on this daemon." }, 503);
      }
      const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
      const rawBody = await c.req.text();
      const result = await handler.ackOutbox({
        authorizationHeader: c.req.header("Authorization") ?? c.req.header("authorization"),
        rawBody,
        releaseOutboundKey: (key: string) => subsystem?.releaseOutboundKey?.(key),
      });
      return c.json(result.body, result.status as never);
    },
  );

  // A shared Slack app across machines: the hub relays an event or click for a channel this machine
  // owns, and it runs through this machine's own inbound router. 503 keeps it in the hub's retry.
  // Registered before /slack/:operation, which would otherwise answer it with 404.
  app.post("/slack/forwarded", authBearerTokenMiddleware({ expectedToken: opts.relayBearerToken ?? null }), async (c) => {
    const body = await c.req.json<{ envelope?: unknown }>().catch(() => null);
    const envelope = body?.envelope;
    if (!envelope || typeof envelope !== "object") return c.json({ error: "envelope_required" }, 400);
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    const result = await subsystem?.acceptForwarded?.(envelope);
    if (!result) return c.json({ error: "slack_inbound_unavailable", message: "This machine's Slack connector isn't enabled with a token, so it can't take relayed events yet." }, 503);
    return c.json({ ok: true, ...result });
  });
  let adminTail: Promise<unknown> = Promise.resolve();

  app.get("/connections", (c) => {
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    let status: Record<string, unknown> | null = null;
    try { status = subsystem?.status() ?? null; } catch { /* unavailable is preserved */ }
    return c.json(connectionsProjection(opts.home ?? getOpenRigHome(), status,
      c.get("settingsStore" as never) as SettingsStore | undefined));
  });

  app.get("/participants", (c) => {
    const result = participantsJsonView(opts.home ?? getOpenRigHome(), c.req.query("organization"));
    return result.ok ? c.json(result) : c.json({ error: "human_registry_unavailable", message: result.error }, 503);
  });

  // OPR.0.6.0.5 — read-only: the same manifest `rig slack manifest` prints. No config, no secrets.
  app.get("/slack/status", (c) => {
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    const snapshot = subsystem?.connectorStatus?.();
    return c.json({ observedAt: new Date().toISOString(), ...(snapshot ?? { state: "unavailable", connector: null }) });
  });

  app.get("/slack/manifest", (c) => c.json(buildSlackAppManifest()));

  // A client fills a channel map or registers a person by choosing from Slack: one live page per request, read with the
  // configured bot token, which never leaves the daemon. Listing needs a resolvable token, not inbound delivery.
  for (const kind of ["channels", "users"] as const) {
    app.get(`/slack/${kind}`, async (c) => {
      const { cfg, problem } = readConfig(opts.home ?? OPENRIG_HOME);
      const configProblem = problem ? { configProblem: problem } : {};
      const token = resolveSecret("SLACK_BOT_TOKEN", { envFile: cfg.secretsEnvFile ?? undefined, ...(opts.slack?.env ? { env: opts.slack.env } : {}) });
      if (!token) {
        return c.json({ error: "slack_not_configured", message: problem
          ? `${problem.message}. Without it, no Slack bot token is configured. Fix the file, or set SLACK_BOT_TOKEN.`
          : "No Slack bot token is configured. Run rig slack setup, or set SLACK_BOT_TOKEN.", ...configProblem }, 503);
      }
      const limit = Number.parseInt(c.req.query("limit") ?? "", 10);
      const page = { cursor: c.req.query("cursor") || undefined, limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100 };
      const result = kind === "channels"
        ? await listPublicChannels(token, page, opts.slack?.fetchImpl)
        : await listUsers(token, page, opts.slack?.fetchImpl);
      if (result.ok) return c.json({ ok: true, [kind]: result.items, nextCursor: result.nextCursor, ...configProblem });
      const r = result.result;
      if (r.error === "missing_scope") {
        const needed = typeof r.json.needed === "string" ? r.json.needed : null;
        return c.json({ error: "slack_missing_scope", needed,
          message: `The Slack app lacks ${needed ?? "a scope"} for this list. Add it to the app and reinstall it.`, ...configProblem }, 403);
      }
      if (r.status === 429 || r.error === "ratelimited") {
        if (r.retryAfterSeconds) c.header("Retry-After", String(r.retryAfterSeconds));
        return c.json({ error: "slack_rate_limited", retryAfterSeconds: r.retryAfterSeconds ?? null, ...configProblem }, 429);
      }
      // A transport failure's message can quote the request, Authorization header included, so it never goes back.
      if (r.status === 0) return c.json({ error: "slack_unreachable", message: "Slack couldn't be reached with the configured bot token. Check the token and the network.", ...configProblem }, 502);
      return c.json({ error: "slack_error", slackError: r.error ?? null, ...configProblem }, 502);
    });
  }

  app.get("/human/:entityId/readiness", async (c) => {
    const entityId = c.req.param("entityId");
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    const gatewayState = String(subsystem?.status().state ?? "unavailable");
    const home = opts.home ?? getOpenRigHome();
    // The person's urgent text route, reported beside the primary channel's readiness and never gating it.
    const textRouteFor = (registry: ReturnType<typeof loadHumanRegistry>) => {
      if (!registry.ok) return undefined;
      const person = registry.entities.find((candidate) => candidate.entityId === entityId);
      return person ? textRouteReadiness(home, c.get("db" as never) as Database.Database | undefined, person, registry.entities) : undefined;
    };
    if (opts.readiness) {
      const readiness = await opts.readiness(entityId, gatewayState);
      const textRoute = readiness ? textRouteFor(readRegistry(home)) : undefined;
      return readiness ? c.json({ ok: true, readiness, ...(textRoute ? { textRoute } : {}) }) : c.json({ error: "human_not_found", entityId }, 404);
    }
    const registry = readRegistry(home);
    if (!registry.ok) return c.json({ error: "human_registry_unavailable", message: registry.error }, 503);
    const human = registry.entities.find((candidate) => candidate.entityId === entityId);
    if (!human) return c.json({ error: "human_not_found", entityId }, 404);
    const textRoute = textRouteFor(registry);
    const { cfg, problem } = readConfig(home);
    const botToken = resolveSecret("SLACK_BOT_TOKEN", { envFile: cfg.secretsEnvFile ?? undefined });
    const readiness = await resolveHumanDeliveryReadiness(
      { human, config: cfg, configProblem: problem, gatewayState, botToken, home },
      { entities: registry.entities },
    );
    return c.json({ ok: true, readiness, ...(textRoute ? { textRoute } : {}) });
  });

  // Quiet hours for a person: one read, plus set, end ("I'm back") and clear. These store and show the window; no
  // delivery decision reads it yet.
  const now = opts.now ?? (() => new Date());
  const quietRoute = (verb: string, handler: (input: { quiet: HumanQuietStore; entityId: string; actor: string; body: Record<string, unknown>; at: Date }) => unknown) =>
    async (c: import("hono").Context) => {
      const entityId = c.req.param("entityId") ?? "";
      const db = c.get("db" as never) as Database.Database | undefined;
      if (!db) return c.json({ error: "quiet_hours_unavailable", message: "The daemon's database isn't available to this route." }, 503);
      const registry = readRegistry(opts.home ?? OPENRIG_HOME);
      if (!registry.ok) return c.json({ error: "human_registry_unavailable", message: registry.error }, 503);
      if (!registry.entities.some((candidate) => candidate.entityId === entityId)) return c.json({ error: "human_not_found", entityId }, 404);
      const body = c.req.method === "GET" ? {} : ((await c.req.json<Record<string, unknown>>().catch(() => ({}))) ?? {});
      let actor = "";
      if (c.req.method !== "GET") {
        const identity = requireSenderIdentity(c, { verb, bodyClaim: typeof body.actor === "string" ? body.actor : null });
        if (!identity.ok) return identity.response;
        actor = identity.session;
      }
      const quiet = new HumanQuietStore(db);
      const at = now();
      try {
        const result = handler({ quiet, entityId, actor, body, at });
        return c.json({ ok: true, entityId, ...(result ?? {}), window: quiet.show(entityId), state: quiet.quietStateFor(entityId, at) });
      } catch (error) {
        if (!(error instanceof QuietWindowError)) throw error;
        const status = error.code === "not_quiet" || error.code === "no_window" ? 409 : 400;
        return c.json({ error: error.code, message: error.message }, status);
      }
    };
  app.get("/human/:entityId/quiet", quietRoute("reading quiet hours", () => undefined));
  app.put("/human/:entityId/quiet", quietRoute("setting quiet hours", ({ quiet, entityId, actor, body, at }) => {
    const timezone = typeof body.timezone === "string" ? body.timezone : "";
    const daily = typeof body.daily === "string" ? body.daily : undefined;
    const until = typeof body.until === "string" ? body.until : undefined;
    if ((daily === undefined) === (until === undefined)) {
      throw new QuietWindowError("invalid_time", "Give either a daily window (HH:MM-HH:MM) or an until-time, not both and not neither.");
    }
    if (daily !== undefined) quiet.setDaily(entityId, { ...parseDailyRule(daily), timezone, setBy: actor, now: at });
    else quiet.setUntil(entityId, { until: resolveUntil(until!, timezone, at), timezone, setBy: actor, now: at });
    return undefined;
  }));
  app.post("/human/:entityId/quiet/end", quietRoute("ending quiet hours", ({ quiet, entityId, actor, at }) =>
    ({ ended: quiet.end(entityId, { endedBy: actor, now: at }) })));
  app.post("/human/:entityId/quiet/clear", quietRoute("clearing quiet hours", ({ quiet, entityId, actor, at }) =>
    ({ cleared: quiet.clear(entityId, { clearedBy: actor, now: at }) })));

  // A person's Needs you notes (person-notes.ts): what OpenRig learned to bring them. Read by anyone (routing, not a wall); written by
  // the person's own edit (Studio's What I bring you) or a distill (the Operator), and undone one change at a time. Whose edit it is
  // comes from who's acting, never from the body. A change by anyone but the person tells them once, as an update in Needs you.
  // The person's own edit (their words, kept verbatim by every distill, and no update to them) needs the person named by the transport
  // (X-OpenRig-Session, as Studio sends it). Named only in the body, or by a request whose origin isn't known, it's recorded as an
  // edit in their name, and they're told, so a claim can neither protect lines as their own words nor keep the change from them.
  const notesRoute = (verb: string, handler: (input: { entityId: string; actor: string; asPerson: boolean; body: Record<string, unknown>; home: string; nameOf: (session: string) => string }) =>
    ReturnType<typeof writePersonNotes> & { kind?: string }) =>
    async (c: import("hono").Context) => {
      const entityId = c.req.param("entityId") ?? "";
      const home = opts.home ?? OPENRIG_HOME;
      const registry = readRegistry(home);
      if (!registry.ok) return c.json({ error: "human_registry_unavailable", message: registry.error }, 503);
      if (!registry.entities.some((candidate) => candidate.entityId === entityId)) return c.json({ error: "human_not_found", entityId, message: notFoundWords(entityId) }, 404);
      if (c.req.method === "GET") {
        const read = readPersonNotes(entityId, home);
        return read.ok ? c.json(read) : c.json({ ok: false, error: read.code, message: read.error }, read.code === "bad_id" ? 400 : 503);
      }
      const body = ((await c.req.json<Record<string, unknown>>().catch(() => ({}))) ?? {}) as Record<string, unknown>;
      const identity = requireSenderIdentity(c, { verb, bodyClaim: typeof body.actor === "string" ? body.actor : null });
      if (!identity.ok) return identity.response;
      const actor = identity.session;
      const person = `${entityId}@external`;
      const asPerson = actor === person && identity.provenance === "transport:v1";
      // Who someone is, in words: a person by their name, anyone else by their seat's name.
      const nameOf = (session: string) => {
        const id = /^(.+)@external$/.exec(session)?.[1];
        return (id && registry.entities.find((e) => e.entityId === id)?.displayName) || session.split("@")[0] || session;
      };
      const result = handler({ entityId, actor, asPerson, body, home, nameOf });
      if (!result.ok) {
        const status = result.code === "stale" || result.code === "nothing_to_undo" ? 409 : result.code === "too_long" ? 413 : result.code === "bad_id" || result.code === "bad_request" ? 400 : 503;
        return c.json({ ok: false, error: result.code, message: result.error }, status);
      }
      // The update's id; false when it couldn't be filed (the change stands, and the one making it is told to tell them another way);
      // null when nobody needs telling (the person's own change, or nothing changed).
      let told: string | false | null = null;
      if (result.changed && !asPerson) {
        const queue = c.get("queueRepo" as never) as Pick<QueueRepository, "create"> | undefined;
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.replace(/\s+/g, " ").trim().slice(0, 300) : `${nameOf(actor)} changed what I bring you.`;
        try {
          const row = await queue?.create({ sourceSession: actor, destinationSession: person, humanIntent: "update", summary: reason,
            body: actor === person
              ? `Changed in your name by a request this machine couldn't confirm came from you. Undo it here, or change it yourself in What I bring you.`
              : `Changed by ${nameOf(actor)}. Undo it here, or change it yourself in What I bring you.`,
            tags: ["person-notes", `person-notes-revision:${result.revision}`] });
          told = row?.qitemId ?? false;
        } catch { told = false; }
      }
      return c.json({ ok: true, entityId, changed: result.changed, revision: result.revision, previous: result.previous, ...(result.kind ? { kind: result.kind } : {}), told });
    };
  app.get("/human/:entityId/notes", notesRoute("reading notes", () => { throw new Error("unreachable"); }));
  app.put("/human/:entityId/notes", notesRoute("writing a person's notes", ({ entityId, actor, asPerson, body, home }) => {
    // The notes' new text, always said: a body without it (or one that isn't JSON) is a malformed request, never an empty note.
    // An explicit "" clears them.
    if (typeof body.text !== "string") return { ok: false, code: "bad_request", error: "Say the notes' text (\"text\", a string; \"\" clears them)." };
    // The person's own edit only when the person is acting; a distill when the one writing says so (the needs-notes skill's --distill);
    // anyone else's change is their edit, recorded as theirs.
    const kind = asPerson ? "person" as const : body.kind === "distill" ? "distill" as const : "edit" as const;
    return { ...writePersonNotes(entityId, { text: body.text, by: actor, kind,
      reason: typeof body.reason === "string" ? body.reason : "", expect: typeof body.expect === "string" ? body.expect : undefined,
      archive: typeof body.archive === "string" ? body.archive : undefined, observed: typeof body.observed === "string" ? body.observed : undefined,
      observedAfter: typeof body.observedAfter === "string" ? body.observedAfter : undefined }, home), kind };
  }));
  app.post("/human/:entityId/notes/undo", notesRoute("undoing a change to a person's notes", ({ entityId, actor, body, home, nameOf }) =>
    undoPersonNotes(entityId, { of: typeof body.of === "string" ? body.of : "", by: actor, nameOf }, home)));

  // What a person did with their cards (person-signals.ts), for the distill of their notes: since `since`, else since the notes last
  // changed (what's new since the last distill), else the last 30 days. Titles and the person's own words, never a card's body.
  app.get("/human/:entityId/signals", (c) => {
    const entityId = c.req.param("entityId") ?? "";
    const db = c.get("db" as never) as Database.Database | undefined;
    if (!db) return c.json({ error: "signals_unavailable", message: "The daemon's database isn't available to this route." }, 503);
    const home = opts.home ?? OPENRIG_HOME;
    const registry = readRegistry(home);
    if (!registry.ok) return c.json({ error: "human_registry_unavailable", message: registry.error }, 503);
    if (!registry.entities.some((candidate) => candidate.entityId === entityId)) return c.json({ error: "human_not_found", entityId, message: notFoundWords(entityId) }, 404);
    const asked = c.req.query("since");
    const notes = readPersonNotes(entityId, home);
    // Where the last distill's review ended (the `through` it saved with); notes from before that was kept: the later of the last change
    // and the last look.
    const lastLook = !notes.ok ? undefined : notes.observedThrough
      ?? [notes.last?.at, notes.observedAt].filter((t): t is string => typeof t === "string").sort().at(-1);
    const since = asked ?? lastLook ?? new Date(now().getTime() - 30 * 86_400_000).toISOString();
    // Going on from a read cut at its limit: the last card it held (asked with `since`, else the one the last distill saved with its end).
    const after = asked !== undefined ? c.req.query("after") || undefined : notes.ok && notes.observedThrough ? notes.observedAfter ?? undefined : undefined;
    const result = personSignals(db, entityId, { since, ...(after ? { after } : {}), now: now() });
    if (!result.ok) return c.json({ error: result.code, message: result.error }, 400);
    return c.json(result);
  });

  // Operating modes for a person: saved modes and the record of applying one. Same person check and actor as quiet
  // hours; applying or ending touches only the person's availability, their quiet window and the modes' own records.
  const modeRoute = (verb: string, handler: (input: { modes: HumanModeService; entityId: string; name: string; actor: string;
    body: Record<string, unknown>; at: Date }) => unknown) =>
    async (c: import("hono").Context) => {
      const entityId = c.req.param("entityId") ?? "";
      const db = c.get("db" as never) as Database.Database | undefined;
      if (!db) return c.json({ error: "modes_unavailable", message: "The daemon's database isn't available to this route." }, 503);
      const home = opts.home ?? OPENRIG_HOME;
      const registry = readRegistry(home);
      if (!registry.ok) return c.json({ error: "human_registry_unavailable", message: registry.error }, 503);
      if (!registry.entities.some((candidate) => candidate.entityId === entityId)) return c.json({ error: "human_not_found", entityId }, 404);
      const body = c.req.method === "GET" ? {} : ((await c.req.json<Record<string, unknown>>().catch(() => ({}))) ?? {});
      let actor = "";
      if (c.req.method !== "GET") {
        const identity = requireSenderIdentity(c, { verb, bodyClaim: typeof body.actor === "string" ? body.actor : null });
        if (!identity.ok) return identity.response;
        actor = identity.session;
      }
      const at = now();
      const jobsRepo = new WatchdogJobsRepository(db);
      const modes = new HumanModeService({ db, availability: registryAvailability(home), now: () => at,
        armScheduledEnd: (application) => armModeScheduledEnd({ jobsRepo, ...application }) });
      try {
        return c.json({ ok: true, entityId, ...(handler({ modes, entityId, name: c.req.param("name") ?? "", actor, body, at }) as Record<string, unknown>) });
      } catch (error) {
        if (error instanceof ModeError) return c.json({ error: error.code, message: error.message }, error.code === "mode_not_found" ? 404 : 400);
        if (error instanceof QuietWindowError) return c.json({ error: error.code, message: error.message }, 400);
        throw error;
      }
    };
  const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  app.get("/human/:entityId/modes", modeRoute("reading modes", ({ modes, entityId }) =>
    ({ modes: modes.list(entityId), current: modes.current(entityId) })));
  app.get("/human/:entityId/modes/:name", modeRoute("reading a mode", ({ modes, entityId, name }) => {
    const mode = modes.saved(entityId, name);
    if (!mode) throw new ModeError("mode_not_found", `${entityId} has no saved mode "${name}"`);
    return { mode };
  }));
  app.put("/human/:entityId/modes/:name", modeRoute("saving a mode", ({ modes, entityId, name, actor, body }) => {
    const quietText = text(body.quiet);
    const timezone = text(body.timezone) ?? "";
    let quiet: QuietRule | null = null;
    if (quietText === "until-end") quiet = { kind: "until-end", timezone };
    else if (quietText) quiet = { kind: "daily", ...parseDailyRule(quietText), timezone };
    const exclusions = Array.isArray(body.exclusions) ? body.exclusions.filter((e): e is string => typeof e === "string" && e.trim() !== "").map((e) => e.trim()) : [];
    return { mode: modes.save(entityId, {
      name,
      availability: { value: text(body.availability), expectedBack: text(body.expectedBack) },
      decisionRoom: { words: text(body.decisionRoom), exclusions },
      delivery: { quiet, account: text(body.account) },
    }, actor) };
  }));
  app.post("/human/:entityId/modes/:name/apply", modeRoute("applying a mode", ({ modes, entityId, name, actor, body, at }) => {
    const until = text(body.until);
    const saved = modes.saved(entityId, name);
    // The CLI always sends a zone with an end time (this machine's, unless --tz). An API caller that sends none gets the
    // mode's quiet-hours zone, else UTC.
    const timezone = text(body.timezone) ?? (saved?.delivery.quiet?.timezone || "UTC");
    const result = modes.apply(entityId, name, { scheduledEnd: until ? resolveUntil(until, timezone, at) : null }, actor);
    return { application: result.application, ended: result.ended, atDesk: result.application === null, unresolved: modes.unresolved(entityId) };
  }));
  // `unresolved`: restorations from earlier modes still pending or failed, owed in the coming-back report until resolved.
  app.get("/human/:entityId/mode", modeRoute("reading the current mode", ({ modes, entityId }) => {
    const current = modes.current(entityId);
    return { current, atDesk: current === null, unresolved: modes.unresolved(entityId) };
  }));
  // For an agent about to ask this person: the decision room of the mode they have on, in their own words, or none. The
  // agent judges whether its decision falls inside it; with none, nothing is decided for them.
  app.get("/human/:entityId/decision-room", modeRoute("reading the decision room", ({ modes, entityId }) => {
    const current = modes.current(entityId);
    if (!current) return { decisionRoom: null, why: "at desk: no mode is on, so ask them" };
    if (!current.settings.decisionRoom) return { decisionRoom: null, why: `${current.modeName} has no decision room, so nothing is decided for them`, modeName: current.modeName };
    return { decisionRoom: { applicationId: current.applicationId, modeName: current.modeName, ...current.settings.decisionRoom } };
  }));
  // The decisions made on this person's behalf under one application, for the account when they're back.
  app.get("/human/:entityId/mode/applications/:applicationId/decisions", (c) => {
    const entityId = c.req.param("entityId");
    const applicationId = c.req.param("applicationId");
    const db = c.get("db" as never) as Database.Database | undefined;
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!db || !queueRepo) return c.json({ error: "modes_unavailable", message: "The daemon's database isn't available to this route." }, 503);
    const application = new HumanModeService({ db }).get(applicationId);
    if (!application || application.entityId !== entityId) return c.json({ error: "application_not_found", entityId, applicationId }, 404);
    const decisions = queueRepo.delegatedDecisionsFor(applicationId).map((item) => ({ qitemId: item.qitemId, summary: item.summary,
      sourceSession: item.sourceSession, decision: item.delegatedDecision }));
    return c.json({ ok: true, entityId, applicationId, modeName: application.modeName, decisions });
  });
  // The facts for the person's "back" account, for one ended application: made from the records only, never composed here.
  app.get("/human/:entityId/mode/applications/:applicationId/account", async (c) => {
    const entityId = c.req.param("entityId");
    const applicationId = c.req.param("applicationId");
    const db = c.get("db" as never) as Database.Database | undefined;
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!db || !queueRepo) return c.json({ error: "modes_unavailable", message: "The daemon's database isn't available to this route." }, 503);
    const home = opts.home ?? OPENRIG_HOME;
    const result = await modeAccount({ modes: new HumanModeService({ db, now }), queueRepo, home, registry: { loadHumanRegistry },
      entityId, applicationId, now: now() });
    if (result.status === "not-found") return c.json({ error: "application_not_found", entityId, applicationId }, 404);
    if (result.status === "still-on") {
      return c.json({ error: "still_on", message: `${result.application.modeName} is still on: end it first (current shows it while it's on)` }, 409);
    }
    return c.json({ ok: true, entityId, account: result.account });
  });
  app.post("/human/:entityId/mode/end", modeRoute("ending a mode", ({ modes, entityId, actor, body }) => {
    const reason = body.reason === "scheduled" ? "scheduled" : "back";
    const ended = modes.end(entityId, reason, actor);
    return { ended, atDesk: modes.current(entityId) === null, unresolved: modes.unresolved(entityId) };
  }));

  // Slack slice 05 (#1679): show the asks still open that enable seeded as history, through ordinary delivery, and say
  // what became of each. Run after enable; enable itself is unchanged. Recorded like enable, with its actor and reason.
  // Registered before /slack/:operation, which answers any other operation with 404.
  app.post("/slack/post-open-asks", async (c) => {
    const body = (await c.req.json<{ actor?: string; reason?: string; waitSeconds?: number }>().catch(() => ({} as { actor?: string; reason?: string; waitSeconds?: number }))) ?? {};
    const actor = requireSenderIdentity(c, { verb: "slack post-open-asks", bodyClaim: typeof body.actor === "string" ? body.actor : null });
    if (!actor.ok) return actor.response;
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    if (!subsystem?.dispatch || !queueRepo) return c.json({ error: "gateway_admin_unavailable" }, 503);
    const home = opts.home ?? OPENRIG_HOME;
    const status = subsystem.status();
    const outboundReady = (status.connector as { outboundReady?: unknown } | undefined)?.outboundReady === true;
    const { cfg, problem } = readConfig(home);
    if (!cfg.enabled || status.state !== "active" || !outboundReady) {
      return c.json({ error: "slack_not_posting", message: problem ? `${problem.message}, so no ask was shown. Fix the file first, then run this again.` : cfg.enabled
        ? "Slack is enabled here but can't post yet (rig slack status says why), so no ask was shown."
        : "Slack isn't enabled on this machine, so no ask was shown. Run rig slack enable first, then this." }, 409);
    }
    const registry = readRegistry(home);
    // Nobody registered yet isn't a broken registry: a shared channel's asks, which enable seeds then too, are still shown.
    if (!registry.ok && registry.noHumans !== true) {
      return c.json({ error: "human_registry_unavailable", message: `Can't tell whose asks are open: ${registry.error}` }, 503);
    }
    const waitSeconds = typeof body.waitSeconds === "number" && body.waitSeconds >= 0 ? Math.min(body.waitSeconds, 60) : 10;
    const pending = adminTail.then(() => runChannelOperation({
      action: "post-open-asks", subject: "slack", actor: actor.session, provenance: actor.provenance,
      reason: (typeof body.reason === "string" && body.reason.trim()) || "show the asks still open after enable",
      before: { enabled: true, active: true },
      run: async () => {
        const value = await postOpenAsks({
          queueRepo, home, loadHumanRegistry: () => registry, minimumLevelThatPosts: cfg.minimumLevelThatPosts,
          dispatch: (op, ref, payload, o) => subsystem.dispatch!(op, ref, payload, o), actor: actor.session, waitMs: waitSeconds * 1000,
        });
        // The posts are out by now: a file that broke meanwhile can't turn them into a failure.
        const enabledNow = (() => { try { return loadConfig(home).enabled; } catch { return undefined; } })();
        return { value, after: { enabled: enabledNow, active: subsystem.status().state === "active" },
          effect: value.asks.some((a) => a.reshown) ? "applied" as const : "no-op" as const };
      },
    }, home));
    adminTail = pending.catch(() => undefined);
    const result = await pending;
    return c.json({ ok: true, ...result.value, receipt: result.receipt });
  });

  app.post("/slack/:operation", async (c) => {
    const operation = c.req.param("operation");
    if (operation !== "enable" && operation !== "disable") return c.notFound();
    const body = (await c.req.json<{ actor?: string; reason?: string }>().catch(() => ({} as { actor?: string; reason?: string }))) ?? {};
    const actor = requireSenderIdentity(c, { verb: `slack ${operation}`, bodyClaim: typeof body.actor === "string" ? body.actor : null });
    if (!actor.ok) return actor.response;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (operation === "disable" && !reason) return c.json({ error: "reason_required", message: "Disabling human delivery requires --reason describing the shutdown." }, 400);
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    const subsystem = c.get("gatewaySubsystem" as never) as SubsystemHandle | undefined;
    if (!subsystem || (operation === "enable" && !queueRepo)) return c.json({ error: "gateway_admin_unavailable" }, 503);
    const home = opts.home ?? OPENRIG_HOME;
    const pending = adminTail.then(async () => {
      const cfg = loadSlackConfig(c, home);
      const enabled = operation === "enable";
      const state = () => ({ enabled: loadConfig(home).enabled, active: subsystem.status().state === "active" });
      return runChannelOperation({
        action: operation, subject: "slack", actor: actor.session, provenance: actor.provenance,
        reason: reason || "enable human delivery", before: state(),
        run: async () => {
          let value = { seeded: 0, onlineStatus: `slack connector already ${enabled ? "enabled" : "disabled"}; no change` };
          if (cfg.enabled === enabled) {
            if (enabled) value.onlineStatus += ". This call did not reload configuration or tokens. To reload, run rig daemon stop, then rig daemon start; environment token overrides still take precedence.";
            return { value, after: state(), effect: "no-op" };
          }
          if (enabled) {
            const loaded = readRegistry(home);
            // Nobody registered yet (a fresh daemon) isn't a broken registry: there's no person's backlog to seed, so enable
            // goes ahead as with a valid empty registry, and says so. A broken registry, or one that can't be read, still
            // refuses: it can't tell whose asks are owed.
            const nobodyRegistered = !loaded.ok && loaded.noHumans === true;
            const registry = nobodyRegistered ? { ok: true as const, entities: [] } : loaded;
            if (!registry.ok) throw new HTTPException(503, { res: c.json({
              error: "human_registry_unavailable",
              message: `Cannot seed the existing delivery backlog: ${registry.error}. Repair the person registry as that says before enabling delivery.`,
            }, 503) });
            const seen = new SeenStore(path.join(home, "state", "slack-outbound-seen.jsonl"));
            const slackOnlyRegistry = {
              ...registry,
              entities: registry.entities.filter((entity) =>
                entity.connectorBindings.some((b) => b.role === "primary" && b.kind === "slack"),
              ),
            };
            const dispatchBuffer = new DispatchBuffer(home);
            value = await seedBacklogAsHistory({
              queue: makeQueuePorts(queueRepo!, {
                loadHumanRegistry: () => slackOnlyRegistry,
                sharedChannels: () => sharedChannelAddresses(home),
              }),
              seen,
              filter: { minimumLevel: cfg.minimumLevelThatPosts },
              buffer: {
                pending: () =>
                  dispatchBuffer.pending().filter((d) => {
                    const p = (d.payload ?? {}) as RelayPayloadCarry;
                    if (p.relayConnectorRef || p.relayEnvelope) return false;
                    return resolvePrimaryRelayBinding(p.destinationSession ?? d.entityBindingRef, registry) === null;
                  }),
              },
              // An ask already waiting for someone registered later isn't seeded, so a later sweep can post it to them.
              ...(nobodyRegistered ? { delivers: "no person is registered yet, so no person's asks were seeded. Register one with a Slack binding "
                + "(rig gateway human add …) so Slack has someone to deliver to: their new alerts deliver, and so can an ask already waiting for them." } : {}),
            });
          } else value.onlineStatus = "slack connector disabled";
          saveConfig({ ...cfg, enabled }, home);
          subsystem.restart();
          return { value, after: state(), effect: "applied" };
        },
      }, home);
    });
    adminTail = pending.catch(() => undefined);
    const result = await pending;
    return c.json({ ok: true, ...result.value, receipt: result.receipt, subsystem: subsystem.status() });
  });

  return app;
}
