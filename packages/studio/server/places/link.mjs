// Link your machines into one Studio.
// Linking is Core's own pairing, with the choice made ON THE MACHINE BEING LINKED:
//   - HOME (the Studio the person links machines into): POST /api/hosts/pair { url, requester } asks the other machine's Core; Core polls
//     it (GET /api/hosts/pair/<pairId>) and, once that machine approves, stores the credential itself (0600) and adds the host entry. The
//     machine then shows in Locations through the existing machines place. This server never sees a credential.
//   - TARGET (the machine being linked): its own Studio lists the requests Core holds (GET /api/hosts/pair-requests) with the confirm, and
//     decides with POST /api/hosts/pair-decision. A personal computer (macOS or Windows, unless its owner marked it a server or work machine)
//     can't be approved without the person's explicit "I understand", checked here, not only in the page.
// Every line must be true of Core's actual grant. Core can't yet keep terminal typing out of a link or unlink one Studio
// alone, so the page states those limits from this machine's real bearer checks (daemon.json, confirmed against /healthz).
//   POST /start            { url, id? }                  -> { ok, pairId, code, machine, id } | { ok, pairId, status: "approved", machine, id, already? }
//                                                           (the machine took it from its network at once) | { ok: false, why, reason }
//   GET  /status/<pairId>                                -> { ok, status: "pending" | "approved" | "denied" | "expired", code? } | { ok: false, why }
//   GET  /requests                                       -> { ok, requests: [...], here: { name, personal, server, terminalSeparate } }
//   POST /decide           { request, decision, understood? } -> { ok, decision } | { ok: false, why, reason }
//   POST /server           { server: boolean }           -> { ok, server }   (this machine is a server or work machine: no extra step)
//   POST /forget           { id }                         -> { ok, id, keyRemoved } | { ok: false, why, reason }   (HOME: forget a linked machine)
// A machine this one can't reach (behind a home router, no tailnet): HOME makes a link attempt (Core's POST /api/hosts/reverse-attempts) and
// shows the one command for that machine; the machine runs it, dials this home itself, and its person approves the code there, as above.
//   POST /attempt          { id }                         -> { ok, attempt, command, id, expiresAt } | { ok: false, why, reason }
//   GET  /attempt/<id>                                   -> { ok, status, code? } | { ok: false, why }
//   POST /feed             { machine }                    -> { ok } | { ok: false, why }: a linked machine's questions reach Needs you (on
//                                                             approval it's done here by itself; this is for one linked before)
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import machinesDefault from "./machines.mjs";

const PAIR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^\d{6}$/;
const QITEM = /^qitem-[A-Za-z0-9-]{6,80}$/;
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The id a person's name for a machine becomes ("My VPS" was refused, its rule said only after the click): lower
 *  case, every run of anything but letters, numbers, dots, dashes and underscores one dash, no leading or trailing dash, at most 64.
 *  "My VPS" -> "my-vps". null when nothing usable is left. @param {unknown} name */
export const idFromName = (name) => {
  const v = String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
  return v && HOST_ID.test(v) ? v : null;
};
const ATTEMPT = /^[A-Za-z0-9_-]{22}$/;
/** Core's setting for taking links from this machine's network without the extra step (host.mjs lets only "true"/"false" through). */
export const ACCEPT_PATH = "/api/config/pairing.accept_network_tickets";
const DESKTOPS = new Set(["darwin", "win32"]);

// Words: the confirm's are drawn by the page; these are the server's own answers, by two tests (say only what's known,
// plus one useful next step).
export const WORDS = {
  notLinkedYou: "This machine hasn't linked your sign-in to a person yet, so nothing was decided. Try again in a moment.",
  badAddress: "That isn't an address this machine can link. Use the other machine's Tailscale name or address, like http://mac-mini:7433.",
  noBearer: (/** @type {string} */ m) => `${m} needs an operator token before it can be linked. On ${m}, set OPENRIG_AUTH_BEARER_TOKEN, restart OpenRig, then link again.`,
  noPerson: (/** @type {string} */ m) => `Nobody on ${m} is set up to approve a link. On ${m}, add yourself with rig gateway human add, then link again.`,
  unreachable: (/** @type {string} */ m) => `${m} couldn't be reached from this machine. Both machines need to be on the same tailnet.`,
  already: "That machine is already linked here.",
  notNow: "This machine couldn't start the link just now. Try again in a minute.",
  older: "This machine's OpenRig is too old to link machines from Studio.",
  noWrites: "This Studio doesn't make changes.",
  unknownLink: "That link isn't one this machine started, or it finished already.",
  understand: "Tick the box first: this looks like a personal computer.",
  // A personal computer isn't linked yet (no per-link permissions or local revoke); servers and work machines proceed.
  personalHeld: "This looks like a personal computer. For now, link only machines you use as shared servers or work machines, because linking gives full control of OpenRig on it.",
  goneRequest: "That request isn't open any more: it expired, was answered, or OpenRig restarted on this machine. Ask for a new link.",
  decided: (/** @type {string} */ d) => `That request was already ${d}.`,
  badChoice: "Not a choice this page offers.",
  // Forget: the server's answers, by the two tests (the page has its own Forget line).
  notLinked: "That machine isn't in this Studio any more.",
  keyLeft: (/** @type {string} */ file) => `It's no longer in this Studio, but its saved key couldn't be deleted. Delete ${file} on this machine.`,
  // A machine this one can't reach.
  badName: "Give it a name with at least one letter or number.",
  nameTaken: "Another machine here already has that name. Choose another.",
  // Dial-in linking is OpenRig's own, off by default: OPENRIG_REVERSE_CHANNEL=1 turns it on, OPENRIG_REVERSE_DIAL_URL says where machines dial.
  // Off, Core has no attempt route (404), which is a setting, never an old OpenRig: updating doesn't turn it on.
  dialOff: "This machine isn't set up for other machines to dial in, so it can't link one that isn't on Tailscale. Link a computer on Tailscale instead, or turn dial-in linking on here: start OpenRig with OPENRIG_REVERSE_CHANNEL=1 and OPENRIG_REVERSE_DIAL_URL set to an address the other machine can reach.",
  noDialUrl: "Dial-in linking is on here, but no address is set for other machines to dial. Set OPENRIG_REVERSE_DIAL_URL to an address the other machine can reach and restart OpenRig, or link a computer on Tailscale instead.",
  unknownAttempt: "That link isn't one this Studio made, or it finished already.",
};

const str = (v, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : "");
/** Who acted, for the record: the verified person, else the admitted person's verified email, else this computer. @param {any} viewer */
export const whoOf = (viewer) => (viewer?.actorEntityId ? `${viewer.actorEntityId}@external` : typeof viewer?.actorSession === "string" && viewer.actorSession ? viewer.actorSession
  : typeof viewer?.admittedEmail === "string" && viewer.admittedEmail ? viewer.admittedEmail : viewer?.actorLocal === true ? "this computer" : DOOR_SOMEONE);

/** The address to link, as Core takes it (an http(s) origin, or a bare host[:port], which Core reads as http). Never a path or credentials. */
export function linkUrl(raw) {
  const s = str(raw, 300);
  if (!s) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`); } catch { return null; }
  if (u.username || u.password || (u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
  if (!/^[a-z0-9.-]{1,253}$/i.test(u.hostname) && !/^\[[0-9a-f:]+\]$/i.test(u.hostname)) return null;
  return u.origin;
}

/** A host id from an address: a name's first label (mac-mini.example.ts.net -> mac-mini), kept to Core's id rule. An IP address is the
 *  id whole, its dots or colons as dashes (its first label would make every tailnet address, 100.x.y.z, the same "100",
 *  so a second machine collided with the first). */
export const idOf = (origin) => {
  try {
    const h = new URL(origin).hostname.replace(/^\[|\]$/g, "");
    const id = h.includes(":") ? h.replace(/:/g, "-") : /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ? h.replace(/\./g, "-") : h.split(".")[0];
    return HOST_ID.test(id) ? id : null;
  } catch { return null; }
};

/** This Studio's own name as it shows it (host.mjs keeps cfg.workspace as a string; an object with name/label is accepted too). */
const studioName = (cfg) => str(typeof cfg?.workspace === "string" ? cfg.workspace : cfg?.workspace?.name ?? cfg?.workspace?.label ?? "", 60);

/** This machine's bearer checks as its daemon recorded them (daemon.json), only when /healthz names that daemon's PID (Core's own rule for
 *  'unknown'). -> { operator, terminal } | null */
export async function bearerChecks(home, get, read = (/** @type {string} */ f) => readFile(f, "utf8")) {
  let state = null;
  try { state = JSON.parse(await read(path.join(home, "daemon.json"))); } catch { return null; }
  const b = state?.bearerChecks;
  if (!b || typeof b.operator !== "string" || typeof b.terminal !== "string") return null;
  const h = await get("/healthz").catch(() => null);
  return h?.status === 200 && Number(h.body?.pid) === Number(state.pid) ? { operator: b.operator, terminal: b.terminal } : null;
}

// Core's two default daemon ports: a person's own machine (7433) and a machine OpenRig hosts (7470). An address given with no port is tried
// on each, in that order, and linked on the one where OpenRig answers (so a hosted peer can be linked from the Tailscale list, and a
// typed name with no port never goes to port 80).
export const CORE_PORTS = [7433, 7470];
const PROBE_MS = 2500;

/** The address to link: as given when it names a port; otherwise the first of Core's default ports where OpenRig answers /healthz here,
 *  then the address on its own scheme's port (Core behind an https proxy); nothing answering: the address as given. */
export async function withCorePort(/** @type {string} */ origin, /** @type {boolean} */ rawHadPort, /** @type {any} */ fetchImpl = fetch) {
  if (rawHadPort) return origin;
  const candidates = [...CORE_PORTS.map((port) => { const u = new URL(origin); u.port = String(port); return u.origin; }), origin];
  for (const c of candidates) {
    try {
      const r = await fetchImpl(`${c}/healthz`, { signal: AbortSignal.timeout(PROBE_MS) });
      const j = r?.ok ? await r.json().catch(() => null) : null;
      if (j && j.status === "ok") return c;
    } catch { /* not there */ }
  }
  return origin;
}
/** Whether the person wrote a port, read from what they typed (URL() erases :80 and :443, its schemes' own ports). */
export const hasPort = (/** @type {unknown} */ raw) => /^(?:https?:\/\/)?(?:\[[^\]]+\]|[^/:@\s]+):\d{1,5}(?:\/)?$/i.test(String(raw ?? "").trim());

export function createLink({ log = (/** @type {string} */ line) => console.error(line), fetchImpl = (/** @type {any} */ u, /** @type {any} */ o) => fetch(u, o), machines = machinesDefault, platform = process.platform, removeFile = (/** @type {string} */ f) => rm(f), readText = (/** @type {string} */ f) => readFile(f, "utf8"), writeText = async (/** @type {string} */ f, /** @type {string} */ t) => { await mkdir(path.dirname(f), { recursive: true }); await writeFile(f, t, { mode: 0o600 }); } } = {}) {
  const serverFile = (cfg) => path.join(cfg?.dataDir || path.join(homedir(), ".openrig-studio"), "link-machine.json");
  const fileMark = async (cfg) => { try { const m = JSON.parse(await readText(serverFile(cfg))); return m && typeof m === "object" ? m : null; } catch { return null; } };
  // Whether this machine takes links from its network without the extra step: Core's own setting (pairing.accept_network_tickets; set
  // wins, unset is Linux on and macOS/Windows off). Core's answer to a read is { value, source } with source "default" when unset. A Core
  // without the setting answers otherwise, and this Studio's own mark (link-machine.json, as before) decides. -> { value, source } | null
  const coreAccept = async (daemon) => {
    const r = await daemon.get(ACCEPT_PATH).catch(() => null);
    const v = r?.status === 200 ? r.body?.value : undefined;
    const value = v === true || v === "true" ? true : v === false || v === "false" ? false : null;
    return value === null ? null : { value, source: String(r?.body?.source ?? "") };
  };
  // A choice the person made here before Core had the setting moves into Core once, and only while Core's value is its default (an explicit
  // Core value always wins). The file then records the move, so resetting Core to its default later doesn't bring the old choice back.
  // -> { value, core }: whether it's marked, and whether this Core has the setting (the page offers Linux's switch only then).
  const markState = async (daemon, cfg) => {
    const [core, file] = await Promise.all([coreAccept(daemon), fileMark(cfg)]);
    // Core can't be read: before the move, the file is still this Studio's own mark; after it, Core holds the truth, so not marked
    // (the extra step stays) rather than a stale "server".
    if (!core) return { value: file?.movedToCore ? false : file?.server === true, core: false };
    if (core.source !== "default" || typeof file?.server !== "boolean" || file.movedToCore) return { value: core.value, core: true };
    if (cfg?.writes !== true) return { value: file.server, core: true };   // a Studio that makes no changes never writes Core, even to move a choice
    const r = await daemon.post(ACCEPT_PATH, { value: String(file.server) }).catch(() => ({ status: 0 }));
    if (r.status !== 200) { log(`studio-ui link: this machine's earlier choice (${file.server ? "a server or work machine" : "not one"}) didn't move into OpenRig yet (Core answered ${r.status})`); return { value: file.server, core: true }; }
    await writeText(serverFile(cfg), JSON.stringify({ ...file, movedToCore: new Date().toISOString() })).catch(() => {});
    log(`studio-ui link: moved this machine's earlier choice (${file.server ? "a server or work machine" : "not one"}) into OpenRig's pairing.accept_network_tickets`);
    return { value: file.server, core: true };
  };
  const markedServer = async (daemon, cfg) => (await markState(daemon, cfg)).value;

  // Anyone admitted links, approves, marks and forgets machines (admission is the host's door). Who did it is recorded: Core takes the
  // verified person on a decision (x-openrig-session), and every link write is noted in this host's log with who acted.
  const noteWho = (/** @type {string} */ what, /** @type {any} */ viewer) => log(`studio-ui link: ${what}, by ${whoOf(viewer)}`);

  async function start(daemon, body, viewer, cfg, hostHeader) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    const given = linkUrl(body?.url);
    if (!given) return { status: 400, body: { ok: false, why: WORDS.badAddress, reason: "bad_address" } };
    const url = await withCorePort(given, hasPort(body?.url), fetchImpl);
    const id = str(body?.id, 64) || idOf(url);
    if (!id || !HOST_ID.test(id) || id === "local") return { status: 400, body: { ok: false, why: WORDS.badAddress, reason: "bad_address" } };
    const machine = new URL(url).hostname;
    // How this Studio describes itself to the machine being linked (Core shows it as the requester's own description): its workspace's name
    // and the address the person opened it at. Never a credential.
    const where = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/i.test(String(hostHeader ?? "")) ? String(hostHeader) : "";
    const name = studioName(cfg) || str(viewer?.studioName, 60);
    const requester = `${name ? `${name}'s Studio` : "A Studio"}${where ? ` (${where})` : ""}`.slice(0, 128);
    const r = await daemon.post("/api/hosts/pair", { url, id, requester });
    if (r.status === 200 && typeof r.body?.pairId === "string") noteWho(`asked to link ${id}`, viewer);
    // The machine took the link from this network at once (it accepts its network's links): linked now, no code to approve there. Core's
    // answer names the stored entry, and the same machine already linked says already: true, which is linked too.
    if (r.status === 200 && typeof r.body?.pairId === "string" && r.body.status === "approved") {
      const h = typeof r.body?.entry?.id === "string" && HOST_ID.test(r.body.entry.id) ? r.body.entry.id : id;
      machines?.linked?.(h); await feedOn(daemon, h);
      return { status: 200, body: { ok: true, pairId: r.body.pairId, status: "approved", machine, id: h, ...(r.body.already === true ? { already: true } : {}) } };
    }
    if (r.status === 200 && typeof r.body?.pairId === "string") return { status: 200, body: { ok: true, pairId: r.body.pairId, code: str(r.body.code, 6), machine, id } };
    const e = String(r.body?.error ?? "");
    // Core says why the machine didn't take it from the network (its setting is off, say), in its own sentence: shown as given, bounded.
    const netWhy = r.body?.network?.accepted === false ? str(r.body.network.message, 400) : "";
    if (e === "pair_target_no_bearer") return { status: 409, body: { ok: false, why: WORDS.noBearer(machine), reason: e } };
    if (e === "pair_human_required" || e === "pair_human_registry_unavailable") return { status: 409, body: { ok: false, why: netWhy || WORDS.noPerson(machine), reason: e } };
    // 409, not 502: a proxy in front of a Studio may replace a 502 with its own error page, and the person would never see these words.
    if (e === "pair_target_unreachable" || r.status === 502) return { status: 409, body: { ok: false, why: WORDS.unreachable(machine), reason: "unreachable" } };
    if (/duplicate|already|token_file_exists|pair_token_exists/i.test(e + " " + String(r.body?.message ?? ""))) return { status: 409, body: { ok: false, why: WORDS.already, reason: "already" } };
    if (r.status === 404) return { status: 501, body: { ok: false, why: WORDS.older, reason: "older" } };
    if (r.status === 403 && r.body?.error === "not a write this machine makes") return { status: 403, body: { ok: false, why: WORDS.noWrites, reason: "no_writes" } };
    return { status: 503, body: { ok: false, why: WORDS.notNow, reason: e || "unavailable" } };
  }

  // A machine this one can't reach: an attempt Core holds for ten minutes, and the command to run on that machine (Core builds it from this
  // home's own dial address; without one configured, this way isn't offered).
  async function attempt(daemon, body, viewer, cfg, hostHeader) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    const id = idFromName(typeof body?.id === "string" ? body.id.slice(0, 200) : "");
    if (!id || id === "local") return { status: 400, body: { ok: false, why: WORDS.badName, reason: "bad_name" } };
    const where = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/i.test(String(hostHeader ?? "")) ? String(hostHeader) : "";
    const name = studioName(cfg) || str(viewer?.studioName, 60);
    const requester = `${name ? `${name}'s Studio` : "A Studio"}${where ? ` (${where})` : ""}`.slice(0, 128);
    const r = await daemon.post("/api/hosts/reverse-attempts", { id, requester });
    if (r.status === 200 && ATTEMPT.test(String(r.body?.attempt ?? ""))) {
      noteWho(`made a link attempt for ${id}`, viewer);
      if (typeof r.body?.command !== "string") return { status: 409, body: { ok: false, why: WORDS.noDialUrl, reason: "no_dial_url" } };
      return { status: 200, body: { ok: true, attempt: r.body.attempt, command: str(r.body.command, 400), id, expiresAt: str(r.body.expiresAt, 40) } };
    }
    if (r.status === 400 && /another machine/i.test(String(r.body?.message ?? ""))) return { status: 409, body: { ok: false, why: WORDS.nameTaken, reason: "name_taken" } };
    // No attempt route: dial-in linking is off on this machine (its default), not an old OpenRig.
    if (r.status === 404) return { status: 409, body: { ok: false, why: WORDS.dialOff, reason: "dial_off" } };
    if (r.status === 403 && r.body?.error === "not a write this machine makes") return { status: 403, body: { ok: false, why: WORDS.noWrites, reason: "no_writes" } };
    return { status: 503, body: { ok: false, why: WORDS.notNow, reason: String(r.body?.error ?? "unavailable") } };
  }

  // A linked machine's questions reach this Studio's Needs you: Core reads Needs you from the machines it subscribes to (feed.subscriptions.
  // <host id>.enabled), and nothing else turns that on for a link, so without this its questions never show. On by default once
  // linked, here. A failure isn't the link's failure: it's said in the log, and Needs you still names the machine it isn't reading.
  async function feedOn(daemon, hostId) {
    if (typeof hostId !== "string" || !HOST_ID.test(hostId) || hostId === "local") return false;
    const r = await daemon.post(`/api/config/feed.subscriptions.${hostId}.enabled`, { value: "true" }).catch(() => ({ status: 0 }));
    if (r.status !== 200) log(`studio-ui link: ${hostId}'s questions aren't on in Needs you yet (Core answered ${r.status})`);
    return r.status === 200;
  }

  // Needs you's "Show their questions here" for a machine already linked without its questions (linked before this, or a failed turn-on).
  async function feed(daemon, body, viewer, cfg) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    const id = str(body?.machine, 64);
    if (!HOST_ID.test(id) || id === "local") return { status: 400, body: { ok: false, why: WORDS.notNow, reason: "bad_machine" } };
    const hosts = await daemon.get("/api/hosts").catch(() => ({ status: 0, body: null }));
    if (hosts.status !== 200 || !(hosts.body?.hosts ?? []).some((h) => h?.id === id)) return { status: 404, body: { ok: false, why: WORDS.notNow, reason: "not_linked" } };
    if (!(await feedOn(daemon, id))) return { status: 503, body: { ok: false, why: WORDS.notNow } };
    noteWho(`turned on ${id}'s questions in Needs you`, viewer);
    return { status: 200, body: { ok: true } };
  }

  async function attemptStatus(daemon, id) {
    if (!ATTEMPT.test(id)) return { status: 404, body: { ok: false, why: WORDS.unknownAttempt } };
    const r = await daemon.get(`/api/hosts/reverse-attempts/${id}`);
    if (r.status === 404) return { status: 404, body: { ok: false, why: WORDS.unknownAttempt } };
    const s = String(r.body?.status ?? "");
    const known = ["waiting-for-machine", "asking", "pending", "approved", "denied", "expired", "failed"];
    if (r.status !== 200 || !known.includes(s)) return { status: 503, body: { ok: false, why: WORDS.notNow } };
    // Shows in Locations at once; the id's kept name goes too (a different machine may be re-linked under an old id).
    if (s === "approved") { const h = typeof r.body?.hostId === "string" ? r.body.hostId : undefined; machines?.linked?.(h); await feedOn(daemon, h); }
    // A failed or declined attempt says why, as Core recorded it on this home (e.g. "No person is registered on the target
    // host…"), never only "didn't finish". Core's own sentence, plain text, bounded.
    const reason = ["failed", "denied"].includes(s) ? str(r.body?.why, 400) : "";
    return { status: 200, body: { ok: true, status: s, ...(CODE.test(String(r.body?.code ?? "")) ? { code: r.body.code } : {}), ...(reason ? { why: reason } : {}) } };
  }

  async function status(daemon, pairId) {
    if (!PAIR_ID.test(pairId)) return { status: 404, body: { ok: false, why: WORDS.unknownLink } };
    const r = await daemon.get(`/api/hosts/pair/${pairId}`);
    const s = String(r.body?.status ?? "");
    if (r.status === 200 && s === "approved") {   // shows at once; the id's kept name goes too; and its questions reach Needs you
      const h = typeof r.body?.entry?.id === "string" ? r.body.entry.id : undefined; machines?.linked?.(h); await feedOn(daemon, h);
    }
    if (r.status === 200 && ["pending", "approved", "denied", "expired"].includes(s)) return { status: 200, body: { ok: true, status: s, ...(s === "pending" && CODE.test(String(r.body?.code ?? "")) ? { code: r.body.code } : {}) } };
    if (r.status === 404) return { status: 404, body: { ok: false, why: WORDS.unknownLink } };
    if (r.status === 502) return { status: 200, body: { ok: true, status: "pending", unreachable: true } };   // the target didn't answer this poll; the link is still open
    return { status: 503, body: { ok: false, why: WORDS.notNow } };
  }

  async function requests(daemon, cfg, viewer) {
    const [r, hosts, checks, mark] = await Promise.all([daemon.get("/api/hosts/pair-requests"), daemon.get("/api/hosts").catch(() => null),
      bearerChecks(cfg?.openrigHome || process.env.OPENRIG_HOME || path.join(homedir(), ".openrig"), daemon.get, readText), markState(daemon, cfg)]);
    const server = mark.value;
    const here = { name: studioName(cfg) || str(hosts?.body?.ownName, 60) || null, personal: DESKTOPS.has(platform) && !server, desktop: DESKTOPS.has(platform), server, ...(mark.core ? { network: true } : {}), writes: cfg?.writes === true,
      // The line "It can't type into a terminal here unless you allow that separately" is true only with this machine's own terminal token.
      terminalSeparate: checks?.terminal === "configured" };
    if (r.status === 404) return { status: 200, body: { ok: true, requests: [], here, older: true } };
    if (r.status !== 200 || !Array.isArray(r.body?.requests)) return { status: 200, body: { ok: false, why: WORDS.notNow, here } };
    const list = r.body.requests.filter((x) => x && CODE.test(String(x.code ?? ""))).map((x) => ({ code: x.code, requester: str(x.requester, 128) || "A Studio",
      createdAt: str(x.createdAt, 40), expiresAt: str(x.expiresAt, 40), status: ["pending", "approved", "denied", "unknown"].includes(x.status) ? x.status : "unknown",
      ...(QITEM.test(String(x.approvalQitemId ?? "")) ? { request: x.approvalQitemId } : {}) }));
    return { status: 200, body: { ok: true, requests: list, here } };
  }

  async function decide(daemon, body, viewer, cfg) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    const decision = body?.decision;
    const request = str(body?.request, 90);
    if ((decision !== "approve" && decision !== "deny") || !(CODE.test(request) || QITEM.test(request))) return { status: 400, body: { ok: false, why: WORDS.badChoice } };
    // A personal computer (a desktop OS not marked a server or work machine) is linked only with the person's explicit "I understand",
    // checked here, not only in the page (the tailnet is the boundary, care scaled to it).
    if (decision === "approve" && DESKTOPS.has(platform) && !(await markedServer(daemon, cfg)) && body?.understood !== true) return { status: 400, body: { ok: false, why: WORDS.understand, reason: "understand" } };
    const author = viewer?.actorEntityId ? `${viewer.actorEntityId}@external` : viewer?.actorSession || null;
    // Behind a door, a decision that lets another machine reach this one is taken only from someone this machine knows as a person: Core
    // would record anyone else's as this computer's person. Refused in the words a local chat send uses for the same case.
    if (viewer?.actorLocal === false && !author) return { status: 403, body: { ok: false, why: WORDS.notLinkedYou, reason: "no_person" } };   // not 409: the card keeps its buttons, so "Try again" can be done
    const r = await daemon.post("/api/hosts/pair-decision", { request, decision, ...(author ? { author } : {}) });
    if (r.status === 200 && r.body?.ok === true) { noteWho(`${decision === "approve" ? "approved" : "declined"} link request ${request}`, viewer); return { status: 200, body: { ok: true, decision } }; }
    const e = String(r.body?.error ?? "");
    if (e === "pair_request_unknown" || e === "pair_request_expired") return { status: 409, body: { ok: false, why: WORDS.goneRequest, reason: e } };
    if (e === "pair_request_decided") return { status: 409, body: { ok: false, why: WORDS.decided(r.body?.decision === "approve" ? "approved" : "declined"), reason: e } };
    if (r.status === 403 && r.body?.error === "not a write this machine makes") return { status: 403, body: { ok: false, why: WORDS.noWrites, reason: "no_writes" } };
    return { status: 503, body: { ok: false, why: WORDS.notNow, reason: e || "unavailable" } };
  }

  // The mark is Core's setting when Core has it (the file then keeps only who set it, marked as moved); an older Core: the file, as before.
  async function setServer(daemon, body, cfg, viewer) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    if (typeof body?.server !== "boolean") return { status: 400, body: { ok: false, why: WORDS.badChoice } };
    const at = new Date().toISOString();
    const [core, file] = await Promise.all([coreAccept(daemon), fileMark(cfg)]);
    // Core holds the mark (the file records the move) but can't be read now: say so, never a file-only write Core would override.
    if (!core && file?.movedToCore) return { status: 503, body: { ok: false, why: WORDS.notNow, reason: "unavailable" } };
    if (core) {
      const r = await daemon.post(ACCEPT_PATH, { value: String(body.server) }).catch(() => ({ status: 0, body: null }));
      if (r.status !== 200) return { status: 503, body: { ok: false, why: WORDS.notNow, reason: String(r.body?.error ?? "unavailable") } };
    }
    await writeText(serverFile(cfg), JSON.stringify({ server: body.server, at, by: whoOf(viewer), ...(core ? { movedToCore: at } : {}) }));
    noteWho(body.server ? "marked this machine a server or work machine" : "unmarked this machine as a server or work machine", viewer);
    return { status: 200, body: { ok: true, server: body.server } };
  }

  // Forget, on the HOME Studio: Core's own POST /api/hosts/remove drops the entry, so nothing more is sent to that machine from here.
  // A newer Core deletes the key file pairing wrote itself and says so; with an older one that file (secrets/host-<id>.token, exactly that
  // path) is deleted here. A key the person placed by hand elsewhere is theirs and stays. It doesn't block the machine's own access.
  async function forget(daemon, body, viewer, cfg) {
    if (cfg?.writes !== true) return { status: 403, body: { ok: false, why: WORDS.noWrites } };
    const id = str(body?.id, 64);
    if (!HOST_ID.test(id) || id === "local") return { status: 400, body: { ok: false, why: WORDS.badChoice } };
    const hosts = await daemon.get("/api/hosts").catch(() => null);
    if (hosts?.status !== 200 || !Array.isArray(hosts.body?.hosts)) return { status: 503, body: { ok: false, why: WORDS.notNow, reason: "unavailable" } };
    const entry = hosts.body.hosts.find((/** @type {any} */ h) => h && h.id === id);
    if (!entry) return { status: 404, body: { ok: false, why: WORDS.notLinked, reason: "not_linked" } };
    const r = await daemon.post("/api/hosts/remove", { id });
    /** Whether its questions stopped being read: true, false (still subscribed), or null (not known). */
    let questionsOff = /** @type {boolean | null} */ (null);
    if (r.status === 200 && r.body?.ok === true) {
      machines?.drop?.(id); noteWho(`forgot ${id}`, viewer);   // Locations reads the list fresh, without this machine
      // Its questions stop being read too. Core's remove takes the machine's feed subscription with its entry, in the same step, and says
      // so (feedSubscriptionRemoved). A Core that doesn't say left it, and its aggregate kept asking a machine it no longer has (Needs you
      // said "Unnamed machine couldn't be checked" after Forget): this place turns it off then, at once, for the id just removed.
      // Not off: logged, and Needs you leaves a machine the registry no longer holds out anyway (needs.mjs remoteAsks).
      if (typeof r.body.feedSubscriptionRemoved === "boolean") {
        questionsOff = r.body.feedSubscriptionRemoved;
        if (!questionsOff) log(`studio-ui link: ${id}'s questions are still subscribed after Forget (Core couldn't remove its subscription)`);
      } else {
        const off = await daemon.post(`/api/config/feed.subscriptions.${id}.enabled`, { value: "false" }).catch(() => ({ status: 0 }));
        questionsOff = off.status === 200;
        if (!questionsOff) log(`studio-ui link: ${id}'s questions are still subscribed after Forget (Core answered ${off.status})`);
      }
    }
    if (!(r.status === 200 && r.body?.ok === true)) {
      if (r.status === 403 && r.body?.error === "not a write this machine makes") return { status: 403, body: { ok: false, why: WORDS.noWrites, reason: "no_writes" } };
      if (r.status === 404) return { status: 501, body: { ok: false, why: WORDS.older, reason: "older" } };
      return { status: 503, body: { ok: false, why: WORDS.notNow, reason: String(r.body?.error ?? "unavailable") } };
    }
    // A Core that deletes the key file pairing wrote says so (tokenFileRemoved); an older one leaves it to this place, as before.
    if (typeof r.body?.tokenFileRemoved === "boolean") return { status: 200, body: { ok: true, id, keyRemoved: r.body.tokenFileRemoved, questionsOff } };
    const own = path.join(cfg?.openrigHome || process.env.OPENRIG_HOME || path.join(homedir(), ".openrig"), "secrets", `host-${id}.token`);
    if (entry.bearer_file !== own) return { status: 200, body: { ok: true, id, keyRemoved: null, questionsOff } };
    try { await removeFile(own); } catch (e) {
      if (/** @type {any} */ (e)?.code !== "ENOENT") return { status: 200, body: { ok: true, id, keyRemoved: false, why: WORDS.keyLeft(own), questionsOff } };
    }
    return { status: 200, body: { ok: true, id, keyRemoved: true, questionsOff } };
  }

  async function handle(req, res, { path: p, json, daemon, viewer, cfg, readBody }) {
    const d = typeof daemon === "function" ? { get: daemon, post: async () => ({ status: 403, body: { error: "not a write this machine makes" } }) } : daemon;
    const sub = String(p ?? "/").replace(/^\/+/, "");
    const body = async () => { try { return JSON.parse((await readBody?.()) || "{}"); } catch { return null; } };
    let r;
    if (sub === "start" && req.method === "POST") r = await start(d, await body(), viewer, cfg, req.headers?.host);
    else if (sub.startsWith("status/") && req.method === "GET") r = await status(d, sub.slice(7));
    else if (sub === "requests" && req.method === "GET") r = await requests(d, cfg, viewer);
    else if (sub === "decide" && req.method === "POST") r = await decide(d, await body(), viewer, cfg);
    else if (sub === "server" && req.method === "POST") r = await setServer(d, await body(), cfg, viewer);
    else if (sub === "forget" && req.method === "POST") r = await forget(d, await body(), viewer, cfg);
    else if (sub === "attempt" && req.method === "POST") r = await attempt(d, await body(), viewer, cfg, req.headers?.host);
    else if (sub.startsWith("attempt/") && req.method === "GET") r = await attemptStatus(d, sub.slice(8));
    else if (sub === "feed" && req.method === "POST") r = await feed(d, await body(), viewer, cfg);
    else return false;
    return json(r.status, r.body), true;
  }
  handle.start = start; handle.status = status; handle.requests = requests; handle.decide = decide; handle.forget = forget; handle.attempt = attempt; handle.attemptStatus = attemptStatus; handle.feed = feed;
  return handle;
}

export default createLink();
