// Preview what your team builds: each worktree owns a loopback listener and exact browser origins. Initial configured ports are
// preferences, not a pool to reassign. Ownership is kept through restarts and settings changes, and retired ports are never reused.
// Studio admits a person with a short-lived ticket bound to that preview and port; the listener swaps it for its own host-only cookie.
// HTTP and hot-reload upgrades follow the worktree's current development server. No request chooses an upstream address, and only the
// app's own cookies cross the gateway, never Studio's or a sign-in proxy's.
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PREVIEW_ID } from "./previews.mjs";
import { studioServer } from "./http-server.mjs";
import { previewOrigins, previewRange, previewOrigin } from "./preview-origins.mjs";

const TICKET_MS = 2 * 60_000, COOKIE_MS = 12 * 3_600_000;
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);
/** The fields that don't cross a proxy in one message: the fixed hop-by-hop ones, and any its own Connection field names (RFC 9110 7.6.1), by any case. */
const hopOf = (headers) => {
  const named = Object.entries(headers ?? {}).filter(([k]) => k.toLowerCase() === "connection").flatMap(([, v]) => (Array.isArray(v) ? v : [v]));
  return new Set([...HOP, ...named.flatMap((v) => String(v ?? "").split(",")).map((t) => t.trim().toLowerCase()).filter(Boolean)]);
};
const b64 = (s) => Buffer.from(s).toString("base64url");
const unb64 = (s) => { try { return Buffer.from(String(s), "base64url").toString("utf8"); } catch { return ""; } };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * A preview's cookie tag: "orp" + 12 hex of an HMAC of its id under the gateway's own key + "_" (each worktree's app
 * session its own). Keyed, so no page can compute another preview's tag from its public id and plant a cookie under it (sha256(id) could be
 * computed in one worktree's page script). Page scripts can't read HttpOnly names, and an app never
 * receives another preview's tagged cookies, so the tag isn't learnable either.
 */
export const cookieTag = (id, key) => `orp${crypto.createHmac("sha256", key).update(`cookie-tag\0${String(id)}`).digest("hex").slice(0, 12)}_`;
const TAGGED = /^orp[0-9a-f]{12}_/;
/**
 * Sign-in cookies an app never gets, sets or claims: those of the sign-in proxies a door is usually built on (Cloudflare Access,
 * oauth2-proxy), and every name the door itself declares (door.md, `cookies`). On a host name the door and a slot share, the browser
 * sends the door's cookie to the slot too, and recording which names an app set can't tell whose cookie it is: an app that set a
 * plain "s" would otherwise be sent the door's "s".
 */
const SIGN_IN_COOKIES = /^(?:CF_Authorization|CF_AppSession|_oauth2_proxy(?:_[A-Za-z0-9]+)*)$/;
/**
 * A Set-Cookie line as it goes to the browser for preview id: an HttpOnly cookie's name tagged (after any __Host-/__Secure- prefix); any
 * other line as it is. Returns the lines to send:
 * - ALWAYS tagged, even a name that already looks tagged, so one preview's app can't plant a cookie under another preview's tag: A's
 *   orp<B>_x comes back only to A, as orp<B>_x.
 * - A deletion (Max-Age <= 0, or Expires in the past) without HttpOnly, the common way to clear a cookie (Express clearCookie(name),
 *   Next's cookies().delete(name)), also goes out under the tagged name, so an app's logout signs ITS worktree out.
 */
export function tagCookie(line, tag, now = Date.now()) {
  const i = line.indexOf("="); if (!tag || i <= 0) return [line];
  const name = line.slice(0, i).trim(), pre = /^__(?:Host|Secure)-/.exec(name)?.[0] ?? "";
  const tagged = `${pre}${tag}${name.slice(pre.length)}${line.slice(i)}`;
  if (/;\s*httponly\s*(?:;|$)/i.test(line)) return [tagged];
  return expires(line, now) ? [line, tagged] : [line];
}
function expires(line, now) {
  const age = /;\s*max-age\s*=\s*(-?\d+)/i.exec(line);
  if (age) return Number(age[1]) <= 0;
  const at = /;\s*expires\s*=\s*([^;]+)/i.exec(line);
  return !!at && Date.parse(at[1]) <= now;
}

export const PREVIEW_WORDS = Object.freeze({
  stopped: (label) => `${label} isn't running now. Start it again, then reload.`,
  removed: (label) => `${label}'s worktree is gone, so there's nothing to show. Ask your team for the current one.`,
  enter: "Open this preview from Studio's Apps. It opens here once Studio has let you in.",
  unknown: "This preview isn't one Studio knows on this machine. Open Apps in Studio to see your team's previews.",
  reload: "Reload",
});

/**
 * Slots from config: [{ port, origin, origins }]. Core writes them: each slot's loopback `origin` plus `origins` with the owner's Tailscale
 * Serve address for that port (Core keeps the single `origin` so an older UI still reads it). A desk Studio with no list gets four loopback
 * slots beside its own port. The single origin or the array, read here only. Every origin is exact (scheme, host, port), never a pattern.
 */
const ORIGIN = /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/;
// A loopback slot answers at localhost too: localhost and 127.0.0.1 are different sites, so with Studio opened at localhost a frame on
// the 127.0.0.1 face never got its SameSite=Lax entry cookie back and every preview answered 403. faceFor picks the name Studio was
// opened on.
const twins = (origins) => [...origins, ...origins.filter((o) => /^http:\/\/127\.0\.0\.1:\d+$/.test(o)).map((o) => o.replace("127.0.0.1", "localhost"))];
export function slotsOf(c, { port, frontDoor } = {}) {
  const given = Array.isArray(c?.previews?.slots) ? c.previews.slots : null;
  const portOk = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;
  if (given) return given.flatMap((s) => {
    const origins = [...new Set(twins([s?.origin, ...(Array.isArray(s?.origins) ? s.origins : [])].filter((o) => typeof o === "string" && ORIGIN.test(o)).map(previewOrigin).filter(Boolean).slice(0, 4)))];
    return portOk(s?.port) && origins.length ? [{ port: s.port, origin: origins[0], origins }] : [];
  });
  if (frontDoor !== "desk" || !Number.isInteger(port)) return [];
  // Only the derived ports that are ports: a desk Studio near the top of the range gets fewer slots (or none), never an address that can't be.
  return [1, 2, 3, 4].map((n) => port + 40 + n).filter(portOk).map((p) => { const o = `http://127.0.0.1:${p}`; return { port: p, origin: o, origins: twins([o]) }; });
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/**
 * Which of a slot's origins serves a person who reached Studio at host `from` (the Host they used): the same name (a machine's ts.net name
 * on its Serve port); loopback for loopback; else a slot of its own https name (one the config gives it). null: this slot can't be reached
 * from there (a desk Studio opened from another device whose previews aren't shared on its tailnet yet).
 */
export function faceFor(slot, from) {
  const name = String(from ?? "").toLowerCase().replace(/:\d+$/, "");
  const us = (slot?.origins ?? [slot?.origin]).filter(Boolean).map((o) => new URL(o));
  return (us.find((u) => u.hostname === name) ?? (LOOPBACK.has(name) ? us.find((u) => LOOPBACK.has(u.hostname))
    : us.find((u) => u.protocol === "https:" && !LOOPBACK.has(u.hostname))))?.origin ?? null;
}

/** A key for tickets and cookies, kept in the data folder (0600) so a restart keeps people in; random per process without one. */
export function previewKey(dataDir) {
  if (!dataDir) return crypto.randomBytes(32);
  const f = path.join(dataDir, "preview.key");
  try { const k = fs.readFileSync(f); if (k.length >= 32) return k; } catch { /* none yet */ }
  const k = crypto.randomBytes(32);
  try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(f, k, { mode: 0o600, flag: "wx" }); return k; }
  catch { try { return fs.readFileSync(f); } catch { return k; } }
}

/**
 * The gateway. reg: previews.mjs's registry (get(id) -> { id, project, branch, worktree, port, gone }); live(id): the preview's current port
 * or null (a fresh look, so a restart on a new port is followed). studioOrigin: where "Open Studio" goes.
 */
export function previewGateway({ slots = [], key, reg, live, studioOrigin = "", studioOrigins = [], dataDir = null, now = () => Date.now(), reserved = [], range, excludePorts = [], routes = [] } = {}) {
  slots = slots.map((s) => ({ ...s, origins: s.origins?.length ? s.origins : [s.origin] }));
  // Studio's own addresses: a top-level first entry may return only to one of them (and only to its /apps/preview/ page).
  const studios = new Set([studioOrigin, ...studioOrigins].filter(Boolean));
  const studioFor = (from) => [...studios].find((o) => { try { return new URL(o).host === String(from ?? "").toLowerCase(); } catch { return false; } }) ?? studioOrigin;
  const doorNames = new Set((Array.isArray(reserved) ? reserved : []).filter((n) => typeof n === "string" && n));
  // A name as the door or a proxy wrote it, or with a __Host-/__Secure- prefix it may carry.
  const isReserved = (name) => { const core = String(name).replace(/^__(?:Host|Secure)-/, ""); return doorNames.has(name) || doorNames.has(core) || SIGN_IN_COOKIES.test(core); };
  const sign = (s) => crypto.createHmac("sha256", key).update(s).digest("base64url");
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const preferred = [...slots], configured = [...slots, ...routes.map(s => ({ ...s, origins: s.origins?.length ? s.origins : [s.origin] }))], ports = previewRange(range), excluded = new Set(excludePorts);
  let store, originError = null;
  try { store = previewOrigins(dataDir, configured); } catch (e) { originError = e; }
  let listening = false, listenGuard = null, allocation = Promise.resolve();
  const servers = [], active = new Map();
  const stopServer = (x) => new Promise((resolve) => { x.sockets.forEach((s) => s.destroy()); x.server.closeAllConnections?.(); x.server.close(() => resolve()); });
  const sync = () => {
    if (!store) return;
    store.retire(reg);
    for (const [port, x] of active) if (x.binding.retired) { stopServer(x); active.delete(port); }
  };
  const tagOf = (id) => cookieTag(id, key);
  // The names apps set HttpOnly (names only, never values), kept with the slots: such a name only ever reaches a browser tagged, so a PLAIN
  // cookie of that name was set by some page's script, and it reaches no preview (one worktree's script
  // setting "shed_session=…" for a signed-out other). Kept across restarts, so the guard holds before an app sets its cookie again.
  // And the names apps set WITHOUT HttpOnly (names only): only those plain cookies ever reach an app. A preview runs code an agent wrote, so
  // nothing the browser holds for this host that no app set (a door's own sign-in cookie on a shared host name, say) is passed on. A
  // cookie a page sets only from script, never through the app's Set-Cookie, doesn't reach the app's server (a named limit).
  const namesFile = dataDir ? path.join(dataDir, "preview-cookie-names.json") : null;
  const kept = (() => { try { const j = JSON.parse(fs.readFileSync(namesFile, "utf8")); return j && typeof j === "object" ? j : {}; } catch { return {}; } })();
  const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  // The HttpOnly names are each preview's own, by preview id (the cookie tag's key is random per process without a data folder, so it
  // can't name them across a restart): one app's HttpOnly "theme" never keeps another app's own plain "theme" away from it. The plain
  // names stay shared, as a script cookie on one host is.
  const guardedBy = new Map(), owned = new Set(names(kept.plain));
  const given = kept && typeof kept.previews === "object" && !Array.isArray(kept.previews) ? kept.previews : {};
  for (const [id, v] of Object.entries(given).slice(0, 256)) guardedBy.set(id, new Set(names(v?.httpOnly)));
  const NONE = new Set();
  const guardedOf = (id) => guardedBy.get(id) ?? NONE;
  const guard = (line, id) => {
    const i = line.indexOf("="), name = i > 0 ? line.slice(0, i).trim() : "";
    if (!name || isReserved(name)) return;
    let into = owned;
    if (/;\s*httponly\s*(?:;|$)/i.test(line)) {
      if (!id || (!guardedBy.has(id) && guardedBy.size >= 256)) return;
      if (!guardedBy.has(id)) guardedBy.set(id, new Set());
      into = guardedBy.get(id);
    }
    if (into.has(name) || into.size >= 256) return;
    into.add(name);
    const previews = Object.fromEntries([...guardedBy].map(([k, v]) => [k, { httpOnly: [...v] }]));
    if (namesFile) try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(namesFile, JSON.stringify({ previews, plain: [...owned] }), { mode: 0o600 }); } catch { /* best effort */ }
  };

  const probe = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
  const slotFor = (b) => ({ ...store.faces(b, configured), id: b.id, binding: b });
  function* candidates() {
    if (!ports) return;
    const first = preferred.map((s) => s.port).filter((p) => p >= ports.from && p <= ports.to);
    const seen = new Set(first);
    yield* first;
    const start = Math.min(ports.to, Math.max(ports.from, (first[0] ?? ports.from) + first.length));
    for (let i = 0; i <= ports.to - ports.from; i++) {
      const p = ports.from + (start - ports.from + i) % (ports.to - ports.from + 1);
      if (!seen.has(p)) yield p;
    }
  }
  async function allocate(id) {
    if (originError) throw originError;
    sync();
    const p = reg.get(id);
    if (!p || p.gone) return null;
    let b = store.find(id, p);
    if (!b) {
      for (const port of candidates()) {
        if (store.used(port) || excluded.has(port) || !await probe(port)) continue;
        b = store.add(id, p, port);
        break;
      }
    }
    if (!b) return null;
    const slot = slotFor(b);
    if (!slots.some((s) => s.port === slot.port)) slots.push(slot);
    if (listening && !await startServer(b)) throw Object.assign(new Error("preview port is busy"), { code: "PREVIEW_PORT_BUSY" });
    return slot;
  }
  function assign(id) {
    // One allocation at a time: concurrent first opens share the journal rather than overwriting one another's ownership.
    const next = allocation.then(() => allocate(id));
    allocation = next.catch(() => {});
    return next;
  }
  const slotOf = (id) => {
    const p = reg.get(id), b = p && store?.find(id, p);
    return b ? slotFor(b) : null;
  };

  /** A ticket for opening preview id in its slot: short-lived, bound to the actual listener port and the id. until (ms since the epoch, or null): when the
   *  sign-in that asked for it ends; the ticket ends by then, and carries it (u) so the slot's cookie ends then too. */
  function ticket(id, slot, until = null) {
    const end = now() + TICKET_MS;
    const body = b64(JSON.stringify({ p: slot.port, id, ...(until === null ? { exp: end } : { exp: Math.min(end, until), u: until }) }));
    return `${body}.${sign(`t.${body}`)}`;
  }
  const readSigned = (tok, kind) => {
    const [body, mac] = String(tok ?? "").split(".");
    if (!body || !mac || !same(mac, sign(`${kind}.${body}`))) return null;
    try { const j = JSON.parse(unb64(body)); return j && Number.isFinite(j.exp) && j.exp > now() ? j : null; } catch { return null; }
  };
  // One cookie name per listener: a browser keeps one jar per host whatever the port, so on a desk (http://127.0.0.1:<port>
  // slots) a shared name let B's entry sign A out. The port names it; on https each slot is its own host and the name is __Host- too.
  const cookieName = (slot) => `${slot.origin.startsWith("https:") ? "__Host-" : ""}openrig_preview_${new URL(slot.origin).port || slot.port}`;
  const cookieOf = (req, slot) => {
    const want = cookieName(slot);
    for (const part of String(req.headers.cookie ?? "").split(/;\s*/)) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i) === want) return part.slice(i + 1); }
    return "";
  };
  // The request's own cookies, minus the gateway's (every slot's) and Studio's own desk cookies, which share the jar on a desk: the app
  // sees only its own.
  const NOT_THE_APPS = /^(?:__Host-)?(?:openrig_preview(?:_[A-Za-z0-9]+)?|studio_person|studio_agent)=/;
  // Each preview's own app session: a browser keeps ONE cookie jar per host whatever the port, so every preview on one
  // name (127.0.0.1, or a machine's ts.net name) would share the app's cookies, and signing into worktree A would sign B in as the same
  // session. The app's HttpOnly cookies are kept per preview: Set-Cookie "name" goes to the browser as "<tag>name" (after any __Host- or
  // __Secure- prefix), and only this preview's come back, un-tagged. Page scripts can't see an HttpOnly cookie, so the rename can't break
  // the app's own JS; a cookie set from script stays as it is, shared (a named limit). The tag is per preview id, not per slot, so a
  // preview keeps its session across gateway restarts.
  const appCookies = (req, id) => {
    const tag = tagOf(id), mine = new Map(), plain = [], guarded = guardedOf(id);
    for (const p of String(req.headers.cookie ?? "").split(/;\s*/)) {
      if (!p || NOT_THE_APPS.test(p)) continue;
      const i = p.indexOf("="), name = i > 0 ? p.slice(0, i) : p, value = i > 0 ? p.slice(i) : "";
      if (isReserved(name)) continue;   // a sign-in's cookie, whoever set a cookie of that name
      const pre = /^__(?:Host|Secure)-/.exec(name)?.[0] ?? "", core = name.slice(pre.length);
      const t = TAGGED.exec(core)?.[0];
      if (!t) { if (!guarded.has(name) && owned.has(name)) plain.push([name, value]); continue; }   // only a plain name an app set; a plain copy of an HttpOnly name: a page's script, never
      if (t === tag) mine.set(pre + core.slice(t.length), value);   // this preview's: back to the app's own name
    }                                                                  // another preview's: never
    const out = [...[...mine].map(([n, v]) => `${n}${v}`), ...plain.filter(([n]) => !mine.has(n)).map(([n, v]) => `${n}${v}`)];
    return out.join("; ");
  };

  const page = (res, code, title, line, { reload = false } = {}) => {
    res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *" });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
      + `<body style="font:15px/1.5 system-ui,sans-serif;margin:2rem;color:#222"><p data-preview-state>${esc(line)}</p>`
      + (reload ? `<p><a href="" data-preview-reload>${esc(PREVIEW_WORDS.reload)}</a></p>` : "")
      + (studioOrigin ? `<p><a href="${esc(studioOrigin)}/apps" target="_top">Open Studio</a></p>` : "") + `</body>`);
  };
  const labelOf = (p) => `${p.project} · ${p.branch}`;

  /** Which preview a slot request is for, after admission: { slot, id, p } or a reason to answer with. */
  function admit(req, slot) {
    const c = readSigned(cookieOf(req, slot), "c");
    const h = slot.binding;
    if (!c || c.p !== slot.port || !h || h.retired || c.id !== h.id) return { why: "enter" };
    const p = reg.get(c.id);
    if (!p || (p.worktree ?? null) !== h.worktree) return { why: "unknown" };
    return { id: c.id, p };
  }

  // Where the preview listens now: live(id) gives { port, host } (the address it was found on: 127.0.0.1, or ::1 for a listener bound only
  // there, such as Vite's localhost on macOS), or a bare port (127.0.0.1), or nothing (stopped).
  const target = (t) => (Number.isInteger(t) ? { port: t, host: "127.0.0.1" } : t && Number.isInteger(t.port) ? { port: t.port, host: t.host === "::1" ? "::1" : "127.0.0.1" } : { port: null, host: "" });

  /** The slot listener's request handler (one per slot). */
  function handle(slot0) {
    // A slot answers at each of its origins (loopback, and the machine's Serve name when shared); a request is served as the origin it came to.
    const faces = new Map((slot0.origins ?? [slot0.origin]).map((o) => [new URL(o).host, o]));
    const at_ = (req) => { const o = faces.get(String(req.headers.host ?? "")); return o ? { ...slot0, origin: o } : null; };
    const fn = async (req, res) => {
      const slot = at_(req);
      if (!slot) { res.writeHead(421, { "content-type": "text/plain" }); return res.end("This preview isn't reached at that address."); }
      const url = new URL(req.url, slot.origin);
      // No service worker on a preview origin: a worker must not intercept the gateway's entry. A browser
      // fetches a worker's script with "Service-Worker: script"; refused, no worker is installed, and an update check of one installed
      // before is answered by clearing the origin's storage, which unregisters it.
      if (String(req.headers["service-worker"] ?? "").toLowerCase() === "script") {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "clear-site-data": '"storage"' });
        return res.end("Previews don't run service workers.");
      }
      if (url.pathname === "/_openrig/preview-enter" && req.method === "GET") {
        const t = readSigned(url.searchParams.get("t"), "t");
        // The slot's cookie lasts 12 hours, or until the sign-in that opened it ends (the ticket's u), whichever comes first. A ticket
        // without u (no sign-in exp, or one minted before u was carried) keeps 12 hours.
        const n = now(), end = Math.min(n + COOKIE_MS, Number.isFinite(t?.u) ? t.u : Infinity), age = Math.floor((end - n) / 1000);
        if (!t || t.p !== slot.port || slot.binding.retired || slot.id !== t.id || age < 1) return page(res, 403, "Preview", PREVIEW_WORDS.enter);
        const body = b64(JSON.stringify({ p: slot.port, id: t.id, exp: end }));
        const secure = slot.origin.startsWith("https:");
        // back: a top-level first entry (a slot behind a sign-in signs the person in at top level, never inside a frame) returns to Studio's
        // own page for this preview; only to studioOrigin, never anywhere else. Otherwise to a path on this slot.
        const back = (() => { try { const b = new URL(url.searchParams.get("back") ?? ""); return studios.has(b.origin) && b.pathname.startsWith("/apps/preview/") ? b.href : null; } catch { return null; } })();
        const to = back ?? (/^\/(?![\/\\])[^\s\\]*$/.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to") : "/");
        // A first entry starts this origin clean (never cookies: the host's are shared across ports). Clearing storage does not end a
        // live document; ownership, rather than this header, keeps one preview's documents away from another's session.
        const before = readSigned(cookieOf(req, slot), "c"), fresh = before?.id === t.id ? {} : { "clear-site-data": '"cache", "storage"' };
        res.writeHead(303, { location: to, "cache-control": "no-store", ...fresh,
          "set-cookie": `${cookieName(slot)}=${body}.${sign(`c.${body}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}` });
        return res.end();
      }
      const a = admit(req, slot);
      if (a.why === "enter") return page(res, 403, "Preview", PREVIEW_WORDS.enter);
      if (a.why === "unknown") return page(res, 404, "Preview", PREVIEW_WORDS.unknown);
      if (a.p.gone) return page(res, 410, labelOf(a.p), PREVIEW_WORDS.removed(labelOf(a.p)));
      // The browser going away (a closed tab, an event stream left) ends the request to the dev server, before or after its answer starts.
      let up = null, left = false;
      res.on("close", () => { left = true; if (!res.writableFinished) up?.destroy(); });
      const { port, host: at } = target(await live(a.id));
      if (left) return;
      if (!port) return page(res, 503, labelOf(a.p), PREVIEW_WORDS.stopped(labelOf(a.p)), { reload: true });
      const headers = forwardHeaders(req, slot, port, { id: a.id });
      up = http.request({ host: at, port, method: req.method, path: req.url, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, backHeaders(r.headers, slot, port, a.id));
        // A preview server that resets mid-answer makes its response emit 'error'; with no listener that exits the host. It ends this answer.
        r.on("error", () => res.destroy());
        r.pipe(res);
      });
      up.on("error", () => { if (!res.headersSent) page(res, 503, labelOf(a.p), PREVIEW_WORDS.stopped(labelOf(a.p)), { reload: true }); else res.destroy(); });
      req.on("error", () => up.destroy());   // the browser going away mid-upload ends the upstream request, never the host
      req.pipe(up);
    };
    fn.upgrade = async (req, socket, head) => {
      // First, before any refusal or wait: a socket that resets with no 'error' listener throws, and that would stop Studio.
      socket.on("error", () => socket.destroy());
      const fail = (code, msg) => { try { socket.end(`HTTP/1.1 ${code} ${msg}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`); } catch { /* closed */ } };
      const slot = at_(req);
      if (!slot) return fail(421, "Misdirected Request");
      const a = admit(req, slot);
      if (a.why || a.p.gone) return fail(403, "Forbidden");
      const { port, host: at } = target(await live(a.id));
      if (socket.destroyed) return;   // gone while the preview was looked up
      if (!port) return fail(503, "Service Unavailable");
      const up = net.connect(port, at, () => {
        const h = forwardHeaders(req, slot, port, { upgrade: true, id: a.id });
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(h).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`)).join("\r\n")}\r\n\r\n`);
        if (head?.length) up.write(head);
        up.pipe(socket); socket.pipe(up);
      });
      up.on("error", () => fail(503, "Service Unavailable"));
      // Either side going away ends both (an upgraded socket allows half-open, so an end alone would leave it open): a closed tab never
      // leaves a socket to the dev server, nor the reverse.
      const both = () => { up.destroy(); socket.destroy(); };
      for (const s of [up, socket]) { s.on("end", both); s.on("close", both); }
      socket.on("error", both);
    };
    return fn;
  }

  /** What the app receives: its own request with the dev server as its host (so a framework's dev-origin checks pass), its own cookies only. */
  function forwardHeaders(req, slot, port, { upgrade = false, id = "" } = {}) {
    const dev = `localhost:${port}`, out = {}, hop = hopOf(req.headers);
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (hop.has(lk) && !(upgrade && (lk === "connection" || lk === "upgrade"))) continue;
      // Studio's sign-in headers (the door's pass, an Access assertion) never reach the app; its own Authorization and cookies do.
      if (lk === "cookie" || lk === "host" || lk.startsWith("x-openrig") || lk === "cf-access-jwt-assertion") continue;
      // No forwarded-host story at all: the dev server sees ONE coherent self, host = origin = localhost:<port>. Next's
      // Server Actions compare the Origin with x-forwarded-host when present, so a slot host there (ours, or one an edge added) aborts
      // every action. Redirects to its own address still come back to the slot (backHeaders).
      if (lk.startsWith("x-forwarded-") || lk === "forwarded") continue;
      // Nor an edge proxy's own headers about the person and the path: a tunnel in front can add cf-connecting-ip (the person's
      // real IP), cf-ipcountry, cf-ray, cf-visitor, cf-warp-tag-id, cf-worker, cf-ew-via and more as the request crosses it. The app gets
      // none of them, nor true-client-ip, x-real-ip or cdn-loop.
      if (lk.startsWith("cf-") || lk === "cdn-loop" || lk === "true-client-ip" || lk === "x-real-ip") continue;
      out[lk] = v;
    }
    out.host = dev;
    const cookies = appCookies(req, id); if (cookies) out.cookie = cookies;
    // The slot's own origin becomes the dev server's (so its own origin checks pass); any OTHER origin goes as it came, so the app's CSRF and
    // websocket-origin checks still refuse a different page on the desk.
    if (out.origin === slot.origin) out.origin = `http://${dev}`;
    if (typeof out.referer === "string") { try { const r = new URL(out.referer); if (r.origin === slot.origin) out.referer = `http://${dev}${r.pathname}${r.search}`; } catch { delete out.referer; } }
    if (upgrade) { out.connection = "Upgrade"; out.upgrade = req.headers.upgrade; }
    return out;
  }
  /** What the person receives: the app's answer, with its own-address redirects pointed at the slot and no cookie for another domain. */
  function backHeaders(h, slot, port, id = "") {
    const out = {}, hop = hopOf(h);
    for (const [k, v] of Object.entries(h)) {
      const lk = k.toLowerCase();
      if (hop.has(lk) || lk === "clear-site-data") continue;   // it would wipe Studio's own desk cookies
      if (lk === "location" && typeof v === "string") { out[lk] = v.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${port}(?=[/?#]|$)`), slot.origin); continue; }
      if (lk === "set-cookie") {
        out[lk] = (Array.isArray(v) ? v : [v]).flatMap((c) => {
          const line = String(c).replace(/;\s*domain\s*=[^;]*/gi, ""), at = line.indexOf("="), name = at > 0 ? line.slice(0, at).trim() : "";
          guard(line, id);
          const lines = tagCookie(line, id ? tagOf(id) : "");
          // A sign-in's name: only ever as the app's own tagged cookie, never plain (that would overwrite, plant or clear the door's).
          return isReserved(name) ? lines.filter((l) => l !== line) : lines;
        });
        continue;
      }
      out[lk] = v;
    }
    return out;
  }

  async function startServer(binding) {
    if (active.has(binding.port)) return active.get(binding.port).ready;
    const slot = slotFor(binding), h = handle(slot), sockets = new Set();
    if (!slots.some((s) => s.port === slot.port)) slots.push(slot);
    const refused = (req) => { try { return typeof listenGuard === "function" ? listenGuard(req) : null; } catch { return "This preview isn't available."; } };
    const server = studioServer((req, res) => {
      const why = refused(req);
      if (why) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); return res.end(why); }
      return h(req, res);
    });
    server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
    server.on("upgrade", (req, socket, head) => {
      if (!refused(req)) return h.upgrade(req, socket, head);
      socket.on("error", () => socket.destroy());
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    });
    const x = { server, sockets, binding, ready: null };
    x.ready = new Promise((resolve) => {
      server.once("listening", () => resolve(true));
      server.on("error", () => resolve(false));
      server.listen(binding.port, "127.0.0.1");
    });
    active.set(binding.port, x); servers.push(server);
    const discard = () => {
      const i = servers.indexOf(server); if (i >= 0) servers.splice(i, 1);
      if (active.get(binding.port)?.server === server) active.delete(binding.port);
    };
    server.on("close", discard); server.on("error", discard);
    return x.ready;
  }
  /** Restore owned listeners; new previews start their own listener when first opened. The returned list grows with them. */
  function listen(guard = null) {
    listening = true; listenGuard = guard;
    try {
      sync();
      for (const b of store?.entries() ?? []) if (!b.retired) startServer(b).catch(() => {});
    } catch (e) { originError = e; }
    return servers;
  }

  return {
    slots, assign, slotOf, ticket, handle, listen, sync,
    async close() { listening = false; await allocation; const all = [...active.values()]; active.clear(); await Promise.all(all.map(stopServer)); },
    origins: () => [...new Set((store?.entries() ?? []).filter((b) => !b.retired).flatMap((b) => slotFor(b).origins))],
    /** Whether this preview can be reached through the address used for Studio. */
    reachableFrom: (id, from) => { const slot = slotOf(id); return !!slot && !!faceFor(slot, from); },
    /**
     * Studio's "open" for preview id, for a person who reached Studio at host `from` (its Host; none: the slot's first origin):
     * { to, origin, top? } (the slot's enter URL on the origin they can reach, with a fresh ticket) or { why }. not_here: its slot isn't
     * reachable from there (a desk Studio's previews not shared on its tailnet yet). exp: the admitted principal's `exp` (seconds since
     * the epoch), when it has one: the slot's cookie ends then, at most 12 hours on. One that isn't a number is taken as already ended,
     * as a live connection takes it (host.mjs holdSession), so its ticket opens nothing.
     */
    async openUrl(id, to = "/", { from, exp } = {}) {
      if (!PREVIEW_ID.test(String(id)) || !reg.get(id)) return { why: "unknown" };
      if (reg.get(id).gone) return { why: "removed" };
      let slot;
      try { slot = await assign(id); } catch (e) { return { why: e.code === "PREVIEW_PORT_BUSY" ? "port_busy" : "origin_state" }; }
      if (!slot) return { why: "no_slot" };
      const face = from === undefined ? slot.origin : faceFor(slot, from);
      if (!face) return { why: "not_here" };
      const path_ = /^\/(?![\/\\])[^\s\\]*$/.test(String(to)) ? to : "/";
      const until = exp === undefined || exp === null ? null : Number.isFinite(Number(exp)) ? Number(exp) * 1000 : 0;
      const enter = (extra = "") => `${face}/_openrig/preview-enter?t=${encodeURIComponent(ticket(id, slot, until))}&to=${encodeURIComponent(path_)}${extra}`;
      // top: the same entry made at top level, coming back to Studio's page for the preview (a door-protected slot's first visit in a tab).
      const home = from === undefined ? studioOrigin : studioFor(from);
      return { to: enter(), origin: face, ...(home ? { top: enter(`&back=${encodeURIComponent(`${home}/apps/preview/${id}`)}`) } : {}) };
    },
  };
}
