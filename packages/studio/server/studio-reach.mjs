// Opening this computer's own Studio from another Studio or from openrig.ai.
// Choosing "<rig> · your computer" from another Studio or from openrig.ai opens THIS computer's Studio, at the first of its addresses that
// answers from that browser. Two halves live here:
//   - the REPORTER: this host tells each openrig.ai installation it's connected through where its Studio answers (PUT <site>/api/connector/
//     studio, with that installation's key, readKeyFile below). At start, on a config change and every 6 h; never in the
//     way of startup; a failure is said once and tried again at the next tick;
//   - the REACH answer (GET /.openrig/reach, served by host.mjs): which installations this Studio is, as sha256 of their ids, so a page that
//     reached an address can tell it reached THIS computer and not, say, the laptop's own Studio at the same localhost port.
// The addresses are what the host really answers at: its own origins (host.mjs originsOf), which today are its two loopbacks only (Core's
// Studio writes no `origins`). A tailnet or LAN origin Core adds later flows through with no change here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// This computer's openrig.ai installation and its key, read from Core's own files (never sent to the browser).
const ID = /^[A-Za-z0-9._-]{1,128}$/, MAX_KEY_FILE = 4096;

/** Core's private network file (`{"version":1,"token":…}`), with Core's own checks (network-bindings.ts readPrivateToken): a regular file,
 *  not a link, small, readable only by this user. Never quotes the file. @returns {string | null} */
export function readKeyFile(file) {
  let st; try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_KEY_FILE || (st.mode & 0o077) !== 0) return null;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;   // this user's own
  let v; try { v = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  return v && v.version === 1 && typeof v.token === "string" && /^[A-Za-z0-9._~+/=-]{8,512}$/.test(v.token) ? v.token : null;
}

/** One installation as Core's GET /api/network/bindings lists it, checked: its local id (the key file's folder), the ACCOUNT's id for it
 *  (installationId: what openrig.ai calls this computer), and the site it was enrolled at (https, or http only when Core allowed it).
 *  null when any of it isn't usable. @returns {{ id: string, account: string, site: URL } | null} */
export function installationOf(i) {
  let site; try { site = new URL(String(i?.site ?? "")); } catch { return null; }
  if (!ID.test(String(i?.id ?? "")) || /^\.+$/.test(String(i?.id)) || !(site.protocol === "https:" || (site.protocol === "http:" && i.allowHttp === true))) return null;
  const account = typeof i.installationId === "string" && ID.test(i.installationId) ? i.installationId : "";
  return { id: String(i.id), account, site };
}
/** Core's key file for an installation (network-installations.ts networkInstallationKeyFile). @param {string} home @param {{ id: string }} i */
export const keyFileOf = (home, i) => path.join(home, "network-secrets", i.id, "key.json");

// The address rule (openrig.ai applies the same rule again when it stores them):
//   tailnet: https, a *.ts.net name or a 100.64.0.0/10 literal (Tailscale Serve);
//   lan: http or https, an RFC 1918 IPv4 literal or a *.local name;
//   localhost: http or https, localhost, 127.0.0.0/8 or [::1];
//   anything else (a public host above all) is dropped: no public tunnels in v1.
// Reported in this order: tailnet, then lan, then localhost (right only from that same computer); each kind keeps the host's own order.
export const MAX_STUDIO_ADDRESSES = 6;
const MAX_CHARS = 200;
const LABELS = "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+";
const TS_NET = new RegExp(`^${LABELS}ts\\.net$`), DOT_LOCAL = new RegExp(`^${LABELS}local$`);
/** @param {string} h @returns {number[] | null} */
const ipv4 = (h) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); return m && m.slice(1).every((x) => Number(x) <= 255) ? m.slice(1).map(Number) : null; };
/** @type {{ kind: "tailnet" | "lan" | "localhost", http: boolean, host: (h: string, ip: number[] | null) => boolean }[]} */
const KINDS = [
  { kind: "tailnet", http: false, host: (h, ip) => (ip ? ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127 : TS_NET.test(h)) },
  { kind: "lan", http: true, host: (h, ip) => (ip ? ip[0] === 10 || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 192 && ip[1] === 168) : DOT_LOCAL.test(h)) },
  { kind: "localhost", http: true, host: (h, ip) => (ip ? ip[0] === 127 : h === "localhost" || h === "[::1]") },
];
const ORIGIN_TEXT = /^https?:\/\/[^/?#@\\\s]+\/?$/i;

/** One of the host's origins as a reportable address, or null (not an origin, or a host no kind allows).
 * @param {unknown} origin @returns {{ url: string, kind: "tailnet" | "lan" | "localhost" } | null} */
export function studioAddressOf(origin) {
  if (typeof origin !== "string" || !origin || origin.length > MAX_CHARS || !ORIGIN_TEXT.test(origin)) return null;
  let u; try { u = new URL(origin); } catch { return null; }
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash || !(u.protocol === "https:" || u.protocol === "http:")) return null;
  const rule = KINDS.find((k) => (u.protocol === "https:" || k.http) && k.host(u.hostname, ipv4(u.hostname)));
  return rule ? { url: u.origin, kind: rule.kind } : null;
}

/** The host's origins as the ordered list openrig.ai keeps: tailnet, lan, localhost; no repeats; at most 6. An origin Core marks public
 * (`publicOrigins`: Tailscale Funnel puts it on the open internet) is never reported, even though it's also in `origins` (Core's design;
 * no public addresses in v1). A Studio with no sign-in is never linked to by openrig.ai.
 * @param {Iterable<unknown>} origins @param {Iterable<unknown>} [publicOrigins]
 * @returns {{ url: string, kind: "tailnet" | "lan" | "localhost" }[]} */
export function studioAddresses(origins, publicOrigins = []) {
  const open = new Set([...(publicOrigins ?? [])].map((o) => studioAddressOf(o)?.url ?? String(o)));
  const seen = new Set(open), all = [];
  for (const o of origins ?? []) { const a = studioAddressOf(o); if (a && !seen.has(a.url)) { seen.add(a.url); all.push(a); } }
  return KINDS.flatMap((k) => all.filter((a) => a.kind === k.kind)).slice(0, MAX_STUDIO_ADDRESSES);
}

/** sha256 hex of an installation's account id: what /.openrig/reach answers, and what a page compares with sha256 of the machine's id. */
export const reachId = (/** @type {string} */ id) => crypto.createHash("sha256").update(String(id)).digest("hex");

const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;   // the same check openrig.ai applies to `instance`
export const REPORT_EVERY_MS = 6 * 60 * 60_000;
/** How often the host looks again (a local read of Core; a PUT only when something is new): a new enrolment, a changed list or a send that
 *  didn't land is sent within this, not after REPORT_EVERY_MS */
export const CHECK_EVERY_MS = 10 * 60_000;
const PUT_TIMEOUT_MS = 10_000, IDS_FRESH_MS = 30_000;

/** @typedef {(p: string, timeoutMs?: number) => Promise<{ status: number, body: any }>} Daemon */
/** @typedef {{ id: string, outcome: "sent" | "refused" | "failed" | "no_key" | "no_account" }} Sent */

/**
 * The reporter and the reach ids, for one host.
 * @param {{ daemon: Daemon, home: string, origins: () => Iterable<unknown>, publicOrigins?: () => Iterable<unknown>, fetchImpl?: typeof fetch,
 *   log?: (line: string) => void, everyMs?: number, readKey?: (file: string) => string | null }} o
 */
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;   // a sign-in client id's shape
export function studioReach({ daemon, home, origins, publicOrigins = () => [], fetchImpl = fetch, log = (line) => console.error(line), everyMs = REPORT_EVERY_MS, checkMs = CHECK_EVERY_MS, readKey = readKeyFile, now = Date.now, keepFile = null, client = () => "" }) {
  /** Core's installations, each checked (installationOf); null when Core didn't answer. */
  const installations = async () => {
    const r = await daemon("/api/network/bindings", 5000);
    const list = r.status === 200 && Array.isArray(r.body?.installations) ? r.body.installations : null;
    return list ? list.map(installationOf).filter((i) => i !== null) : null;
  };
  // Said once: a line per installation when its outcome changes (a failure isn't repeated every tick), never the key.
  /** @type {Map<string, string>} */
  const said = new Map();
  const say = (/** @type {string} */ key, /** @type {string} */ outcome, /** @type {string} */ line) => { if (said.get(key) !== outcome) { said.set(key, outcome); if (line) log(line); } };

  let lastSig = "", lastSentAt = 0;
  /** One report: a PUT to each installation's site with its own key. Never throws. @returns {Promise<Sent[] | null>} */
  async function report() {
    try {
      const list = await installations();
      if (!list) { say("*", "bindings", "studio-ui: couldn't read this computer's openrig.ai connections from Core; its Studio addresses will be sent at the next try"); return null; }
      if (!list.length) { say("*", "none", ""); return []; }
      const health = await daemon("/healthz", 5000), instance = String(health.body?.selfHostId ?? "");
      if (!INSTANCE.test(instance)) { say("*", "instance", "studio-ui: Core hasn't said its host id yet; this computer's Studio addresses will be sent at the next try"); return null; }
      say("*", "ok", "");
      // A sign-in client id, when the caller passes one: openrig.ai links this computer's rig to that Studio on the same account, so the
      // network page shows one Location for both. This Studio has no sign-in, so the host passes none.
      const c = String(client() ?? "");
      // No sign-in client (signed out, or none set up): client: null, so openrig.ai ends any earlier link and Core stops sharing as that
      // account. Leaving it out would keep the old link.
      const body = JSON.stringify({ instance, addresses: studioAddresses(origins(), publicOrigins()), client: CLIENT_ID.test(c) ? c : null });
      // Sent only when something is new since the last report that fully landed: the installations, the addresses, or REPORT_EVERY_MS
      // gone by (the heartbeat that keeps studio_reported_at honest). Anything that didn't land is sent again at the next check.
      const sig = `${list.map((i) => i.id).sort().join(",")}|${body}`;
      if (sig === lastSig && now() - lastSentAt < everyMs) return [];
      const out = await Promise.all(list.map(async (i) => /** @type {Promise<Sent>} */ (send(i, body))));
      if (out.every((x) => x.outcome === "sent")) { lastSig = sig; lastSentAt = now(); } else lastSig = "";
      return out;
    } catch (e) {
      say("*", "error", `studio-ui: sending this computer's Studio addresses failed (${String(/** @type {any} */ (e)?.name || "error")}); trying again at the next tick`);
      return null;
    }
  }
  /** @param {{ id: string, account: string, site: URL }} i @param {string} body @returns {Promise<Sent>} */
  async function send(i, body) {
    const where = `${i.id} at ${i.site.host}`;
    if (!i.account) { say(i.id, "no_account", `studio-ui: Core doesn't name the account's id for ${where}; its Studio addresses aren't sent`); return { id: i.id, outcome: "no_account" }; }
    // A key file that isn't private is never used (Core's own rule, as connection() refuses it): nothing is sent for that installation.
    const key = readKey(keyFileOf(home, i));
    if (!key) { say(i.id, "no_key", `studio-ui: the key for ${where} can't be used (missing, or readable by other users); its Studio addresses aren't sent`); return { id: i.id, outcome: "no_key" }; }
    let r;
    try {
      r = await fetchImpl(new URL("/api/connector/studio", i.site), { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
        body, redirect: "manual", signal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
    } catch (e) {
      say(i.id, "failed", `studio-ui: sending Studio addresses to ${where} failed (${String(/** @type {any} */ (e)?.name || "error")}); trying again at the next tick`);
      return { id: i.id, outcome: "failed" };
    }
    try { await r.body?.cancel(); } catch { /* drained */ }
    if (r.status >= 200 && r.status < 300) { say(i.id, "sent", ""); return { id: i.id, outcome: "sent" }; }
    say(i.id, `refused:${r.status}`, `studio-ui: ${where} refused this computer's Studio addresses (${r.status}); trying again at the next tick`);
    return { id: i.id, outcome: "refused" };
  }

  // One report at a time; a change while one runs sends again after it (the newest addresses win).
  /** @type {Promise<any> | null} */
  let running = null, again = false;
  const kick = () => {
    if (running) { again = true; return running; }
    running = report().finally(() => { running = null; if (again) { again = false; kick(); } });
    return running;
  };
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** At start: a report now (not awaited: startup never waits on openrig.ai), then a check every CHECK_EVERY_MS (sending only what's new,
   *  and every REPORT_EVERY_MS at most apart), on a timer that never holds the process. */
  const start = () => { if (timer) return; kick(); timer = setInterval(kick, checkMs); timer.unref?.(); };
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  /** A config change: report again, once started. */
  const changed = () => { if (timer) { lastSig = ""; kick(); } };   // an explicit change always sends, new or not

  // The reach ids, read from Core and kept briefly, so a page's checks don't each cost a Core read. The last good answer stands while Core
  // doesn't answer.
  /** @type {{ at: number, ids: string[] } | null} */
  let known = null;
  /** sha256 hex of each installation (account id) this Studio is connected through. @returns {Promise<string[]>} */
  async function ids(now = Date.now()) {
    if (known && now - known.at < IDS_FRESH_MS) return known.ids;
    let list = null; try { list = await installations(); } catch { list = null; }
    if (!list) return known?.ids ?? [];
    known = { at: now, ids: [...new Set(list.filter((i) => i.account).map((i) => reachId(i.account)))] };
    return known.ids;
  }
  // The networks this computer is enrolled in, for a self-hosted Studio's chooser: never blank. Core's bindings
  // read lists the enrollments (installations) and the seat bindings; an enrollment is connected while one of its bindings is 'active'
  // there. Core can't name the network (installations[].name is the installation's own name), so openrig.ai is asked with each
  // enrollment's own key (GET /api/connector/studio): a name, or a refusal (401/403: it ended there, so not connected). Kept NET_FRESH_MS.
  // The last answer openrig.ai gave is also kept on this computer (keepFile, Studio's own data folder), so a cold start with openrig.ai
  // out of reach still shows the networks as of then, marked stale: never blank.
  /** @type {{ at: number, askedAt: number, sig: string, value: NetworkOf, ttl?: number } | null} */
  let net = null;
  /** @type {Promise<NetworkOf> | null} one read at a time: page loads that arrive together share it */
  let netFlight = null;
  let kept = readKept(keepFile);   // the last fresh answer: this run's, else the one kept on this computer
  /** @type {Map<string, string>} enrollment id -> the network's name, as openrig.ai last gave it */
  const learned = new Map((kept?.networks ?? []).filter((n) => n.name).map((n) => [n.id, n.name]));
  /** The kept answer, as the chooser shows it: stale, as of when openrig.ai last answered. @returns {NetworkOf | null} */
  const fromKept = () => (kept?.networks.length ? { known: true, none: false, networks: kept.networks, stale: true, asOf: kept.at } : null);
  /** @returns {Promise<NetworkOf>} */
  // Core's enrollments and seat bindings are read again every CORE_RECHECK_MS (local and cheap), and openrig.ai is asked again only when
  // they changed (an enrollment, a seat connected or disconnected) or the answer's age passed NET_FRESH_MS (STALE_MS while out of reach).
  // So right after enrolling, or after a seat connects, the chooser doesn't keep an old 'No network' or 'Not connected'.
  function network(now = Date.now()) {
    if (net && now - net.at < CORE_RECHECK_MS) return Promise.resolve(net.value);
    return (netFlight ??= readNetwork(now).finally(() => { netFlight = null; }));
  }
  /** @returns {Promise<NetworkOf>} */
  async function readNetwork(/** @type {number} */ now) {
    const r = await daemon("/api/network/bindings", 5000).catch(() => null);
    const raw = r?.status === 200 && Array.isArray(r.body?.installations) ? r.body.installations : null;
    if (!raw) return net?.value ?? fromKept() ?? { known: false };
    const bindings = Array.isArray(r.body?.bindings) ? r.body.bindings : [];
    const list = raw.map(installationOf).filter((i) => i !== null).slice(0, NET_MAX);
    // Never enrolled anywhere: honestly "No network".
    if (!list.length) { net = { at: now, askedAt: now, sig: "", value: { known: true, none: true } }; return net.value; }
    const sig = list.map((i) => `${i.id}:${bindings.some((b) => b && b.installationId === i.id && b.state === "active") ? 1 : 0}`).join(",");
    if (net && net.sig === sig && now - net.askedAt < (net.ttl ?? NET_FRESH_MS)) { net = { ...net, at: now }; return net.value; }
    const health = await daemon("/healthz", 5000).catch(() => null), instance = String(health?.body?.selfHostId ?? "");
    const answers = await Promise.all(list.map(async (i) => ({ i, bound: bindings.some((b) => b && b.installationId === i.id && b.state === "active"),
      asked: INSTANCE.test(instance) ? await askName(i, instance) : null })));
    for (const { i, asked } of answers) if (asked?.name) learned.set(i.id, asked.name);
    // openrig.ai answered for at least one (a name or a refusal): a fresh answer, kept on this computer. None answered: out of reach, so
    // each is connected only as last known (and still bound here), marked stale as of that answer; never known: not connected.
    const reached = answers.some((x) => x.asked !== null);
    const wasOn = new Map((kept?.networks ?? []).map((n) => [n.id, n.connected === true]));
    const networks = answers.map(({ i, bound, asked }) => ({ id: i.id, name: learned.get(i.id) ?? "", site: i.site.host,
      connected: bound && (reached ? asked?.refused !== true : wasOn.get(i.id) === true),
      ...(asked && !asked.refused && !asked.name && !learned.get(i.id) ? { unnamed: true } : {}) }));
    if (reached) { kept = { at: now, networks }; writeKept(keepFile, kept); net = { at: now, askedAt: now, sig, value: { known: true, none: false, networks } }; return net.value; }
    // Kept briefly (STALE_MS), so while openrig.ai stays out of reach each page load doesn't ask every site again (10 s each).
    net = { at: now, askedAt: now, sig, value: { known: true, none: false, networks, stale: true, asOf: kept?.at ?? null }, ttl: STALE_MS };
    return net.value;
  }
  /** openrig.ai's answer for one enrollment: its network's name, or refused (it ended there); null when there's no answer. */
  async function askName(/** @type {{ id: string, account: string, site: URL }} */ i, /** @type {string} */ instance) {
    const key = i.account ? readKey(keyFileOf(home, i)) : null;
    if (!key) return null;
    try {
      const u = new URL("/api/connector/studio", i.site); u.searchParams.set("instance", instance);
      const res = await fetchImpl(u, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
      if (res.status === 401 || res.status === 403) { try { await res.body?.cancel(); } catch { /* drained */ } return { refused: true, name: "" }; }
      const j = res.status === 200 ? await res.json().catch(() => null) : null;
      if (res.status !== 200) { try { await res.body?.cancel(); } catch { /* drained */ } }
      const name = typeof j?.network?.name === "string" ? j.network.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      // An answer with no name is a network nobody has named yet (openrig.ai calls it "Your network"): answered, unnamed.
      return res.status === 200 && j && typeof j === "object" ? { refused: false, name } : null;
    } catch { return null; }
  }
  return { report: kick, start, stop, changed, ids, network };
}
/** One enrollment as the chooser shows it: its network's name ("" while openrig.ai hasn't named it), the site, whether it's connected.
 * stale: openrig.ai couldn't be reached, so this is as of asOf (ms; null when it never answered).
 * @typedef {{ id: string, name: string, site: string, connected: boolean, unnamed?: boolean }} NetworkRow
 * @typedef {{ known: false } | { known: true, none: true } | { known: true, none: false, networks: NetworkRow[], stale?: boolean, asOf?: number | null }} NetworkOf */
const NET_MAX = 8;
const STALE_MS = 60_000;
const CORE_RECHECK_MS = 5_000;   // how often Core's own enrollments and bindings are read again (they're local)   // an out-of-reach answer is asked again after a minute (a fresh one after NET_FRESH_MS)   // enrollments asked about at once; more than a few on one computer is unusual
const NET_FRESH_MS = 10 * 60_000;

/** Where a page checks it reached this Studio. */
export const REACH_PATH = "/.openrig/reach";
/**
 * GET /.openrig/reach?h=<sha256 hex of an installation's account id>: { ok: true, match: true | false }, readable from any origin, never
 * cached, no credentials. The caller names the one machine it's checking: the answer is only whether this Studio is
 * that one. It never lists ids, so a site that doesn't already know a machine's id learns only that a Studio answers here, never a stable
 * value to recognise the same person across sites with (a Studio here has no sign-in, and Firefox has no local network permission).
 * No h, or one that isn't 64 hex: match false.
 * @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res @param {() => Promise<string[]>} idsOf
 */
export async function serveReach(req, res, idsOf) {
  const cors = { "access-control-allow-origin": "*", "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (req.method === "OPTIONS") { res.writeHead(204, { ...cors, "access-control-allow-methods": "GET" }); return res.end(); }
  if (req.method !== "GET") { res.writeHead(405, { ...cors, allow: "GET, OPTIONS" }); return res.end(); }
  let h = ""; try { h = new URL(req.url ?? "/", "http://x").searchParams.get("h") ?? ""; } catch { /* no h */ }
  const match = /^[0-9a-f]{64}$/.test(h) && (await idsOf().catch(() => [])).includes(h);
  res.writeHead(200, { ...cors, "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, match }));
}

/** The chooser's last answer kept on this computer: { at, networks } checked, or null. Never throws. @param {string | null} file */
function readKept(file) {
  if (!file) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const networks = Array.isArray(j?.networks) ? j.networks.filter((n) => n && typeof n.id === "string" && typeof n.site === "string").slice(0, NET_MAX)
      .map((n) => ({ id: n.id, name: typeof n.name === "string" ? n.name.slice(0, 80) : "", site: n.site.slice(0, 200), connected: n.connected === true, ...(n.unnamed === true ? { unnamed: true } : {}) })) : [];
    return Number.isFinite(j?.at) ? { at: j.at, networks } : null;
  } catch { return null; }
}
/** Keep the answer: written whole (a temp file renamed over it), this user's only. A failure keeps the last one. @param {string | null} file @param {any} v */
function writeKept(file, v) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 }); fs.renameSync(tmp, file);
  } catch { /* the in-memory answer still stands */ }
}
