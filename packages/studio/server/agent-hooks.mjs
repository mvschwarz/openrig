// The apps runtime's server hooks behind a door, with a way in for this machine's agents.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// Core gives the Studio SDK this module as its server hooks (contract/server-hooks.md) instead of the bare door, only when a Studio has
// a door, a local socket and an agent port. It does two things:
//
// - People: admission is the door's own. The door module (OPENRIG_STUDIO_DOOR) is loaded and installed with the same ctx, and what it
//   returns is passed through as it is: admission, describe, transformShell, place, onHealth, child. close closes the agent socket
//   below, then calls the door's. Nothing about a person's request changes, except that an identity header it carries is dropped
//   before the door's admission sees it (below).
// - Agents: one more listener, a unix socket (OPENRIG_STUDIO_AGENT_APPS_SOCKET) beside the UI host's local socket, in the same folder.
//
// Owner-only, precisely:
// - What it gives: the principal { access: "agent", agent: "<member@rig>" }, and the identity header the apps read,
//   x-openrig-identity: {"agent":"<member@rig>"}. An agent is attributed as itself, by its seat, never as a person or the owner.
// - Who can reach it: only processes running as the Studio's own user on this machine. The socket is 0600, in a folder that is 0700,
//   owned by that user, under its home, with no folder above it writable by another user (prepareLocalSocket). Of those, only Core's
//   UI host sends on it, and only for a seat it has already checked with Core as running on this machine (host.mjs seatIsLive), named
//   in x-openrig-session.
// - What it keeps out: a person or process on another machine, and any other user on this one, can't open the socket, so they can't
//   be taken for an agent. Everything from outside the machine reaches the apps through the UI host's TCP port and the door, as before;
//   this socket has no TCP listener and nothing on the network leads to it.
// - What it refuses: a request with no seat, more than one, or one that isn't exactly member@rig gets 403 and reaches no app. Every
//   other header is dropped except plain request metadata, so a cookie, Authorization, a sign-in pass, or an identity header sent
//   on this socket never reaches an app; the identity header is written here, from the checked seat alone. WebSocket upgrades are
//   refused (403): the public apps an agent opens (Files, Writing) use plain requests, and the terminals stay a person's.
//
// - What the apps are told: with the socket open, every Node child the SDK starts (the runtime and the providers) gets
//   OPENRIG_STUDIO_IDENTITY_HEADER=x-openrig-identity through the SDK's child.env, added to the door's own child.env. A provider reads
//   that header only when it's named so and the SDK's child key marker is present (contract/server-hooks.md, "the child key"). For the
//   header to name no one falsely, a person's request has any x-openrig-identity dropped before the door's admission sees it, so only
//   this socket (from the checked seat) or the door itself writes one.
//
// When the socket can't be made (its folder fails the check, its path is too long or taken by something that isn't a socket), one
// boot log line says why and the runtime runs on with the door alone: people are unaffected, and an agent finds no apps to open.
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { AGENT_SEAT, prepareLocalSocket } from "./local-socket.mjs";
import { studioServer } from "./http-server.mjs";

export const DOOR_ENV = "OPENRIG_STUDIO_DOOR";
export const SOCKET_ENV = "OPENRIG_STUDIO_AGENT_APPS_SOCKET";
/** Where apps read who is asking: the established identity header (contract/server-hooks.md, "Headers"). */
export const IDENTITY_HEADER = "x-openrig-identity";
/** The environment variable that names it to the SDK's children (the apps runtime and the providers). */
export const IDENTITY_ENV = "OPENRIG_STUDIO_IDENTITY_HEADER";
/** The header Core's UI host names the checked seat in, on this socket only. */
export const SEAT_HEADER = "x-openrig-session";
// The headers that go on to the apps: plain request metadata and body framing, nothing that says who someone is.
const KEEP = new Set(["host", "connection", "accept", "accept-language", "content-type", "content-length", "transfer-encoding", "range",
  "if-none-match", "if-modified-since", "origin", "x-openrig-conversation"]);
const SOCKET_MAX_BYTES = 103;

const refuse = (res, status, why) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ ok: false, why }));
};

/** The checked seat a request carries: exactly one x-openrig-session value in the shape member@rig, else null. */
export function seatOf(req) {
  const all = req.headersDistinct?.[SEAT_HEADER] ?? (req.headers[SEAT_HEADER] == null ? [] : [req.headers[SEAT_HEADER]].flat());
  return all.length === 1 && typeof all[0] === "string" && AGENT_SEAT.test(all[0]) ? all[0] : null;
}

/** The request's headers for an agent: only the KEEP names, then the identity header from the seat. Returns nothing; rewrites req. */
export function agentHeaders(req, seat) {
  for (const k of Object.keys(req.headers)) if (!KEEP.has(k)) delete req.headers[k];
  req.headers[IDENTITY_HEADER] = JSON.stringify({ agent: seat });
}

/** Drops every copy of the identity header from a request, in each view of its headers. Returns nothing; rewrites req. */
export function dropIdentity(req) {
  // Node builds headers and headersDistinct from rawHeaders on first read, so both are built before rawHeaders shrinks.
  const h = req.headers, d = req.headersDistinct, raw = req.rawHeaders;
  if (h) delete h[IDENTITY_HEADER];
  if (d) delete d[IDENTITY_HEADER];
  if (Array.isArray(raw)) for (let i = raw.length - 2; i >= 0; i -= 2) if (String(raw[i]).toLowerCase() === IDENTITY_HEADER) raw.splice(i, 2);
}

/** The door's admission for people, with any identity header a request carries dropped first; a malformed one as it came. */
function admitPeople(a) {
  if (!a || typeof a.http !== "function" || typeof a.upgrade !== "function") return a;
  return {
    http(req, ...rest) { dropIdentity(req); return a.http.call(a, req, ...rest); },
    upgrade(req, ...rest) { dropIdentity(req); return a.upgrade.call(a, req, ...rest); },
  };
}

/** The door's child seam with the identity header named in child.env, after the door's own env; a malformed one as it came. */
function childNaming(c) {
  if (c != null && (typeof c !== "object" || (c.env != null && typeof c.env !== "function"))) return c;
  const door = c ?? {};
  const out = {};
  for (const k of ["nodeArgs", "headers"]) if (door[k] !== undefined) out[k] = typeof door[k] === "function" ? door[k].bind(door) : door[k];
  out.env = () => ({ ...(door.env ? door.env() : {}), [IDENTITY_ENV]: IDENTITY_HEADER });
  return out;
}

/** The agent socket's request handler: a checked seat is routed as that agent; anything else is refused. */
export function agentHandler(route) {
  return (req, res) => {
    const raw = String(req.url ?? "");
    let url = null; if (/^\/(?!\/)/.test(raw)) { try { url = new URL(raw, "http://x"); } catch { url = null; } }
    if (!url) return refuse(res, 400, "That request isn't a path.");
    const seat = seatOf(req);
    if (!seat) return refuse(res, 403, "This socket serves this machine's Studio, for an agent it has checked.");
    agentHeaders(req, seat);
    try { return Promise.resolve(route(req, res, url, { access: "agent", agent: seat })).catch(() => { if (!res.headersSent) refuse(res, 503, "The apps runtime couldn't answer that."); else res.destroy(); }); }
    catch { if (!res.headersSent) return refuse(res, 503, "The apps runtime couldn't answer that."); res.destroy(); }
  };
}

/** Opens the agent socket: the folder checked (or made 0700), a stale socket replaced, the socket 0600. Resolves the server, or null
 *  with a log line when it can't. */
export async function listenAgentSocket(sock, { route, log, home = homedir() }) {
  try {
    if (typeof sock !== "string" || !path.isAbsolute(sock) || Buffer.byteLength(sock) > SOCKET_MAX_BYTES) throw new Error(`the agent socket path isn't an absolute path of at most ${SOCKET_MAX_BYTES} bytes`);
    prepareLocalSocket(sock, { home });
  } catch (e) { log(`agents: no agent socket (${/** @type {any} */ (e)?.message ?? e}); agents find no apps here`); return null; }
  const server = studioServer(agentHandler(route));   // the same header handling as every Studio server
  server.on("upgrade", (_req, socket) => { try { socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); } catch { socket.destroy(); } });
  server.on("clientError", (_e, socket) => { try { socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); } catch { socket.destroy(); } });
  const ok = await new Promise((resolve) => {
    server.once("error", (e) => { log(`agents: no agent socket (${/** @type {any} */ (e)?.code ?? e}); agents find no apps here`); resolve(false); });
    server.listen(sock, () => resolve(true));
  });
  if (!ok) return null;
  try { fs.chmodSync(sock, 0o600); } catch { /* the folder is 0700 either way */ }
  server.on("error", () => {});
  log(`agents: this machine's agents open the apps on ${sock}`);
  return server;
}

export default async function install(ctx) {
  const door = ctx?.env?.[DOOR_ENV];
  if (typeof door !== "string" || !path.isAbsolute(door)) throw new Error(`${DOOR_ENV} must name the door module (an absolute path)`);
  const mod = await import(pathToFileURL(door).href);
  if (typeof mod.default !== "function") throw new Error(`the door ${door}: the default export must be install(ctx)`);
  const hooks = await mod.default(ctx);
  // Something malformed goes back as it came, so the SDK refuses it exactly as it would refuse the door alone.
  if (!hooks || typeof hooks !== "object" || !hooks.admission || (hooks.close != null && typeof hooks.close !== "function")) return hooks;
  const server = await listenAgentSocket(ctx.env[SOCKET_ENV], { route: ctx.route, log: (l) => ctx.log?.(l), home: ctx.env.HOME || homedir() });
  // The contract's fields, read from the door's own object (its methods keep it as `this`); anything malformed goes on as it is.
  const out = {};
  for (const k of ["describe", "admission", "transformShell", "place", "onHealth", "child"]) {
    const v = hooks[k];
    if (v !== undefined) out[k] = typeof v === "function" ? v.bind(hooks) : v;
  }
  // Only with the agent socket open: then the apps read the identity header, so no person's request may bring one in.
  if (server) { out.admission = admitPeople(hooks.admission); out.child = childNaming(hooks.child); }
  out.close = () => {
    if (server) { try { server.close(); server.closeAllConnections?.(); } catch { /* already closed */ } }
    if (typeof hooks.close === "function") return hooks.close();
  };
  return out;
}
