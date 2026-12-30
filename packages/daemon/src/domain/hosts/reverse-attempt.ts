// Pairing a machine the home can't reach: over a short-lived connection the machine opens to the home, the home runs today's pair
// client. Correlation, not authority: the attempt id only matches the incoming connection to the owner's attempt. The authority is
// today's, in exactly two places: the home's owner starts the attempt (operator bearer), and the machine's person approves the pairing
// request on the machine (/api/hosts/pair-decision). The token leaves the machine only on the first decided read of
// /api/hosts/pair-request/:id, as today, and only those two pairing paths cross an attempt connection.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context, Hono, Next } from "hono";
import { constantTimeEqual } from "../../middleware/auth-bearer-token.js";
import { besideTokenFileOf, pairedMarkerOf, pairedTokenFileOf, recordPairedToken } from "./paired-token.js";
import { addHostEntry, replaceReversePairingCredential } from "./hosts-registry-writer.js";
import { allRegistryEntries, loadHostRegistry, defaultHostRegistryPath, isReverseEntry, RESERVED_HOST_IDS } from "./hosts-registry-reader.js";
import type { ChannelWire, ReverseChannelHub } from "./reverse-channel.js";
import { getOpenRigHome } from "../../openrig-compat.js";

const ATTEMPT_TTL_MS = 10 * 60_000;
const POLL_MS = 2_000;
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The attempt route's own id shape (22 base64url characters: 16 random bytes); the '-r' ingress matches exactly this. */
export const ATTEMPT_ID = /^[A-Za-z0-9_-]{22}$/;
export const REVERSE_ATTEMPT_ROUTE = "/api/reverse-channel/attempt/:attempt";

export type AttemptStatus = "waiting-for-machine" | "asking" | "pending" | "approved" | "denied" | "expired" | "failed";
export interface Attempt { id: string; hostId: string; requester: string; createdAt: number; used: boolean; status: AttemptStatus; code?: string; why?: string; events: Array<{ at: string; what: string }> }

/** The attempts this home made, in memory (a restart forgets them, as it forgets pairing requests). */
export class ReverseAttempts {
  private readonly attempts = new Map<string, Attempt>();
  constructor(private readonly hub: ReverseChannelHub, private readonly deps: { home?: () => string; registryPath?: () => string; now?: () => number; pollMs?: number } = {}) {}
  private now() { return (this.deps.now ?? Date.now)(); }
  private note(a: Attempt, what: string) { a.events.push({ at: new Date(this.now()).toISOString(), what }); }
  private home() { return (this.deps.home ?? getOpenRigHome)(); }
  private tokenFile(hostId: string) { return join(this.home(), "secrets", `host-${hostId}.token`); }
  /** Whether pairing owns `file` for this id now: a pairing name whose bytes its marker still names. */
  private owns(hostId: string, file: string) { return pairedTokenFileOf({ id: hostId, bearer_file: file }, this.home()) !== null; }

  /** A new attempt for `hostId`: a fresh id, or one a machine that dials in already holds (pairing it again). */
  create(hostId: string, requester: string): Attempt {
    if (!HOST_ID.test(hostId)) throw new Error("a host id the registry takes (letters, digits, '.', '_', '-')");
    // The registry's reserved ids, refused here rather than after the person approved (the entry write would refuse them then).
    if (RESERVED_HOST_IDS.has(hostId)) throw new Error(`'${hostId}' is a reserved host id (${[...RESERVED_HOST_IDS].sort().join(", ")}); choose another`);
    // Link attempts hold their own channels under 'attempt-<id>' in the same hub, so a machine's id can't start that way.
    if (hostId.startsWith("attempt-")) throw new Error("an id starting with 'attempt-' is kept for link attempts; choose another");
    const loaded = loadHostRegistry((this.deps.registryPath ?? defaultHostRegistryPath)());
    const taken = loaded.ok ? allRegistryEntries(loaded.registry).find((e) => e.id === hostId) : undefined;
    if (taken && !isReverseEntry(taken)) throw new Error(`'${hostId}' is already another machine's id here; choose another`);
    const id = randomBytes(16).toString("base64url");
    const a: Attempt = { id, hostId, requester: requester.slice(0, 128) || "another OpenRig machine", createdAt: this.now(), used: false, status: "waiting-for-machine", events: [] };
    this.note(a, taken ? "attempt created (pairing a machine that dials in again)" : "attempt created");
    this.attempts.set(id, a);
    return a;
  }
  get(id: string): Attempt | undefined {
    const a = this.attempts.get(id);
    if (a && this.now() - a.createdAt > ATTEMPT_TTL_MS && ["waiting-for-machine", "asking", "pending"].includes(a.status)) {
      a.status = "expired"; this.note(a, "attempt expired");
    }
    return a;
  }

  /** The machine's connection: accepted once, for an unexpired attempt (constant-time on the id). */
  claim(presented: string): Attempt | null {
    if (!ATTEMPT_ID.test(presented)) return null;
    for (const a of this.attempts.values()) {
      if (constantTimeEqual(presented, a.id)) {
        if (a.used || this.get(a.id)?.status === "expired") return null;
        a.used = true; this.note(a, "machine connected");
        return a;
      }
    }
    return null;
  }

  /** Today's pair client over the attempt connection: ask, poll, and on approval store the token and a reverse entry. */
  async run(a: Attempt): Promise<void> {
    const key = `attempt-${a.id}`;
    const fetchVia = this.hub.fetchVia(undefined);
    const base = `http://reverse-channel.openrig.invalid/${key}`;
    const ac = new AbortController();
    const deadline = setTimeout(() => ac.abort(new Error("attempt expired")), Math.max(0, ATTEMPT_TTL_MS - (this.now() - a.createdAt)));
    deadline.unref?.();
    try {
      if (this.get(a.id)?.status === "expired") return;
      a.status = "asking";
      const r = await fetchVia(`${base}/api/hosts/pair-request`, { method: "POST", signal: ac.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ requester: a.requester }) });
      const j = (await r.json().catch(() => ({}))) as { pairId?: string; code?: string; error?: string; message?: string };
      if (r.status !== 200 || !j.pairId) { a.status = "failed"; a.why = j.message ?? j.error ?? `pair-request ${r.status}`; this.note(a, `asked: ${a.why}`); return; }
      a.code = j.code; a.status = "pending"; this.note(a, `asked: code ${j.code}`);
      while (this.now() - a.createdAt <= ATTEMPT_TTL_MS) {
        await new Promise((res) => setTimeout(res, this.deps.pollMs ?? POLL_MS));
        if (ac.signal.aborted) throw ac.signal.reason;
        const p = await fetchVia(`${base}/api/hosts/pair-request/${encodeURIComponent(j.pairId)}`, { signal: ac.signal });
        const s = (await p.json().catch(() => ({}))) as { status?: string; token?: string };
        if (s.status === "pending" || s.status === undefined) continue;
        if (s.status !== "approved" || !s.token) { a.status = s.status === "expired" ? "expired" : "denied"; this.note(a, `decided: ${a.status}`); return; }
        this.note(a, "decided: approved; the token arrived on this read");
        if (this.now() - a.createdAt > ATTEMPT_TTL_MS) { a.status = "expired"; this.note(a, "attempt expired"); return; }
        this.store(a, s.token);
        return;
      }
      a.status = "expired"; this.note(a, "expired waiting for the decision");
    } catch (e) {
      a.status = ac.signal.aborted ? "expired" : "failed"; a.why = (e as Error).message; this.note(a, `${a.status}: ${a.why}`);
    } finally {
      clearTimeout(deadline);
      try { this.hub.channelOf(key)?.emit({ t: "attempt-done", status: a.status, ...(a.status === "approved" ? { hostId: a.hostId } : {}) }); } catch { /* gone */ }
      this.hub.detach(key, 1000, "attempt finished");
    }
  }

  /** The token file and the reverse entry, as /pair/:id stores an http host's, written only now, after the machine's person approved.
   *  Which file: the one pairing already owns for this entry (pairing again replaces it: written beside, then renamed over); else
   *  pairing's own path, host-<id>.token, when nothing is there or pairing owns what is; else, when a file pairing didn't write sits
   *  there (a person's, or one pairing can't tell), a fresh pairing file beside it. The person's file is never overwritten, and the
   *  pairing they approved still finishes. The file, its ownership marker and the entry change together: any step that fails puts the
   *  previous file and marker back (none, for a new file), so a failed attempt leaves the previous grant working and nothing
   *  half-written. A person's edit that lands late is never claimed or rolled over: the marker names the bytes pairing wrote, a file
   *  that changed before its marker sends the grant beside it, a rollback puts the previous file back only while it still holds this
   *  attempt's bytes, and previous bytes that can't be read send the grant beside them too. */
  private store(a: Attempt, token: string): void {
    const fail = (why: string) => { a.status = "failed"; a.why = why; this.note(a, why); };
    const home = this.home(), own = this.tokenFile(a.hostId);
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    const registryPath = (this.deps.registryPath ?? defaultHostRegistryPath)();
    const loaded = loadHostRegistry(registryPath);
    const existing = loaded.ok ? allRegistryEntries(loaded.registry).find((e) => e.id === a.hostId) : undefined;
    if (existing && !isReverseEntry(existing)) return fail(`'${a.hostId}' became another machine's id while waiting`);
    const current = existing ? pairedTokenFileOf(existing, home) : null;
    let file = current ?? (!existsSync(own) || this.owns(a.hostId, own) ? own : besideTokenFileOf(a.hostId, home));
    let before: Buffer | null = null, beforeMarker: Buffer | null = null;
    try { before = existsSync(file) ? readFileSync(file) : null; beforeMarker = existsSync(pairedMarkerOf(file)) ? readFileSync(pairedMarkerOf(file)) : null; }
    catch { file = besideTokenFileOf(a.hostId, home); before = null; beforeMarker = null; }
    const written = Buffer.from(`${token}\n`);
    // A file this attempt created holds its bytes or, after a write that failed part-way, a beginning of them: only then is it ours to
    // remove. Anything else at that path (an EEXIST, a person's file) is never touched.
    const ourPart = (p: string) => { try { const now = readFileSync(p); return now.length <= written.length && written.subarray(0, now.length).equals(now); } catch { return false; } };
    const create = (p: string) => {
      try { writeFileSync(p, written, { mode: 0o600, flag: "wx" }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST" && ourPart(p)) rmSync(p, { force: true }); throw err; }
    };
    // A new file, created exclusively; one that appears at pairing's own path meanwhile is someone's, so the grant goes beside it.
    const writeNew = () => {
      try { create(file); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || file !== own) throw err;
        file = besideTokenFileOf(a.hostId, home); before = null; beforeMarker = null;
        create(file);
      }
    };
    try {
      if (before) {
        const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
          // Checked again just before replacing: a file a person put here meanwhile stays, and the grant goes beside it.
          if (this.owns(a.hostId, file)) renameSync(tmp, file);
          else { rmSync(tmp, { force: true }); file = besideTokenFileOf(a.hostId, home); before = null; beforeMarker = null; writeNew(); }
        } catch (err) { rmSync(tmp, { force: true }); throw err; }   // the rename is atomic: the previous file is unchanged
      } else writeNew();
    } catch (err) { return fail(`the token file couldn't be written: ${(err as Error).message}`); }
    let marker = pairedMarkerOf(file);
    const restore = () => {
      try {
        // Roll back only our write. An intervening person edit (or unreadable evidence) stays.
        if (!readFileSync(file).equals(written)) return;
        if (before) { const t = `${file}.${randomBytes(4).toString("hex")}.restore`; writeFileSync(t, before, { mode: 0o600, flag: "wx" }); renameSync(t, file); }
        else rmSync(file, { force: true });
        if (beforeMarker) writeFileSync(marker, beforeMarker, { mode: 0o600 }); else rmSync(marker, { force: true });
      } catch (err) { this.note(a, `the previous token file couldn't be put back (${(err as Error).message})`); }
    };
    // Ownership, recorded as part of pairing (as /pair/:id does): without the marker the pairing isn't finished.
    try {
      recordPairedToken(file, written);
      // The file may have changed after the rename. Do not claim those bytes: deliver beside it.
      if (!this.owns(a.hostId, file)) {
        file = besideTokenFileOf(a.hostId, home); before = null; beforeMarker = null;
        writeNew(); marker = pairedMarkerOf(file); recordPairedToken(file, written);
        // The same check for the fresh file beside it: changed while it was written, it's not registered (and, not ours, not removed).
        if (!this.owns(a.hostId, file)) { restore(); return fail("the new token file changed while it was being written, so nothing was replaced; try again"); }
      }
    } catch (err) { restore(); return fail(`the token file's ownership marker couldn't be written: ${(err as Error).message}`); }
    const changed = existing ? replaceReversePairingCredential(a.hostId, file, registryPath)
      : addHostEntry({ id: a.hostId, transport: "reverse", bearer_file: file, notes: `paired over an attempt connection ${new Date(this.now()).toISOString().slice(0, 10)}` }, registryPath);
    if (!changed.ok) { restore(); a.status = "failed"; a.why = changed.error; this.note(a, `entry refused: ${changed.error}`); return; }
    // The entry now names the new grant. A channel still held under this id was opened with the previous one (a machine pairing again,
    // or another machine taking over the id), so it's closed now: until the machine dials in with its new grant, nothing sent for this
    // host, the new grant included, can go down the previous connection. Nothing to close for a first pairing.
    this.hub.detach(a.hostId, 4000, "replaced by a new pairing");
    // The entry's previous file, when pairing can't confirm it as its own (unreadable, or changed), is never deleted: it no longer grants
    // this machine, and the note names it so a person can check it and delete it.
    const was = existing && typeof existing.bearer_file === "string" ? existing.bearer_file : "";
    if (was && was !== file && current !== was && existsSync(was)) this.note(a, `the previous token file ${was} couldn't be confirmed as pairing's, so it stays as it is; it no longer grants this machine`);
    a.status = "approved";
    this.note(a, file !== own && file !== current ? `token file written beside ${own}, a file pairing didn't write, which stays as it is`
      : existing ? "token file replaced; the machine dials in with its new grant" : "token file and reverse entry written");
  }
}

/**
 * The home's attempt routes. The owner's (behind the operator bearer the caller passes as `guard`), off the reverse-channel prefix so a
 * public way in to that prefix can't reach them: POST /api/hosts/reverse-attempts {id, requester} and GET /api/hosts/reverse-attempts/:id.
 * The machine's: the upgrade at /api/reverse-channel/attempt/:attempt, claimed only by a real WebSocket upgrade (a plain GET can't burn
 * an attempt) and only once.
 */
export function registerAttemptRoutes(app: Hono, upgradeWebSocket: (h: (c: Context) => unknown) => unknown, hub: ReverseChannelHub, attempts: ReverseAttempts, guard: (c: Context, next: Next) => Promise<unknown>, opts: { dialUrl?: () => string | null } = {}) {
  app.post("/api/hosts/reverse-attempts", guard as never, async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { id?: string; requester?: string };
    try {
      const a = attempts.create(String(b.id ?? ""), String(b.requester ?? ""));
      const dialUrl = opts.dialUrl?.() ?? null;
      return c.json({ attempt: a.id, hostId: a.hostId, expiresAt: new Date(a.createdAt + ATTEMPT_TTL_MS).toISOString(),
        ...(dialUrl ? { dialUrl, command: `rig host dial-home ${dialUrl} --attempt ${a.id}` } : {}) });
    } catch (e) { return c.json({ error: "bad_attempt", message: (e as Error).message }, 400); }
  });
  app.get("/api/hosts/reverse-attempts/:attempt", guard as never, (c) => {
    const a = attempts.get(c.req.param("attempt"));
    return a ? c.json({ status: a.status, code: a.code ?? null, hostId: a.hostId, why: a.why ?? null, events: a.events }) : c.json({ error: "unknown" }, 404);
  });
  const claimGuard = async (c: Context, next: Next) => {
    if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") return c.json({ error: "upgrade_required" }, 426);
    const a = attempts.claim(c.req.param("attempt") ?? "");
    if (!a) return c.json({ error: "unauthorized" }, 401);
    c.set("reverseAttempt" as never, a as never);
    await next();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).get(REVERSE_ATTEMPT_ROUTE, claimGuard, (upgradeWebSocket as any)((c: Context) => {
    const a = c.get("reverseAttempt" as never) as unknown as Attempt;
    const key = `attempt-${a.id}`;
    return {
      onOpen(_e: unknown, ws: ChannelWire) { hub.attach(key, ws); void attempts.run(a); },
      onMessage(e: { data: unknown }) { hub.channelOf(key)?.onFrame(e.data); },
      onClose() { const ch = hub.channelOf(key); if (ch) hub.release(key, ch); },
    };
  }));
}

/** The machine's side of an attempt: answers only today's two pairing paths, over the connection it opened. */
export function attemptAllows(method: string, path: string): boolean {
  let p: string; try { p = new URL(path, "http://machine.invalid").pathname; } catch { return false; }
  return (method === "POST" && p === "/api/hosts/pair-request") || (method === "GET" && /^\/api\/hosts\/pair-request\/[0-9a-f-]{36}$/.test(p));
}

/** why: this machine's own daemon's reason for refusing the attempt's pair request (such as no registered person to approve it), so the
 *  person who ran dial-home reads the fix, not only the outcome word. With outcome "unreached" (the connection never opened, so nothing
 *  reached the home and the link command is unused) or "not-opened" (something answered, maybe the home, and whether the link command was
 *  used isn't known), what answered instead and what to do (attemptRefusal). */
export interface AttemptDialResult { outcome: string; hostId?: string; code?: string; why?: string;
  /** Cloudflare's own refusal turned the dial away (attemptRefusal's blocked case), with the home's host: the command says who can let this
   *  computer through. */
  blocked?: true; home?: string }

/** Why an attempt's connection never opened, from one plain GET of the same address: never followed, and with only the door's pass the
 *  attempt was given, minus hop-by-hop headers (a plain GET can't use an attempt: the home's own route answers it 426, before any claim).
 *  "unreached" only when what answered shows nothing reached the home: a sign-in door's own 401, a redirect, or Cloudflare's own refusal
 *  (521-523 or 525-530, a challenge, or its block page; a `server: cloudflare` or `cf-ray` header alone marks an answer that only passed through it).
 *  Anything else is "not-opened": something answered, maybe the home itself, or nothing could be asked (the home may have taken the attempt
 *  before the answer to its connection was lost), so whether the link command was used isn't known. A check cancelled by `signal` learns
 *  nothing and rejects. `timeoutMs` bounds it (at most 5 s). */
export async function attemptRefusal(opts: { homeUrl: string; attempt: string; headers?: Record<string, string>; signal?: AbortSignal; fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<{ outcome: "unreached" | "not-opened"; why: string; blocked?: true }> {
  const base = opts.homeUrl.replace(/\/$/, "");
  let origin = base; try { origin = new URL(base).origin; } catch { /* as given */ }
  const unreached = (what: string, next: string) => ({ outcome: "unreached" as const,
    why: `${what}. Nothing reached the home, so this link command is still unused. ${next}, then run the same command again while it's under 10 minutes old.` });
  const notOpened = (why: string) => ({ outcome: "not-opened" as const, why });
  // Only end-to-end headers: an upgrade or connection header from a headers file would make this GET a socket request that claims the attempt.
  const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).filter(([k]) => !HOP_BY_HOP.has(k.toLowerCase())));
  const limit = AbortSignal.timeout(Math.max(1, Math.min(5_000, opts.timeoutMs ?? 5_000)));
  let r: Response;
  try {
    r = await (opts.fetchImpl ?? fetch)(`${base}/api/reverse-channel/attempt/${encodeURIComponent(opts.attempt)}`, { headers, redirect: "manual",
      signal: opts.signal ? AbortSignal.any([opts.signal, limit]) : limit });
  } catch (e) {
    if (opts.signal?.aborted) throw e;   // cancelled: it learned nothing
    const cause = (e as { cause?: { code?: unknown } }).cause?.code;
    return notOpened(`${origin} couldn't be reached from this machine${typeof cause === "string" && /^[A-Z_]{3,40}$/.test(cause) ? ` (${cause})` : ""}, so the link's connection didn't open, and whether this link command was used isn't known. Check the address, or try from another network, then try the same command again while it's under 10 minutes old, or make a new one on the home.`);
  }
  // Cloudflare's own refusal is told by its status, its challenge header or its block page; the body is read only to look for that page.
  const viaCloudflare = (r.headers.get("server") ?? "").toLowerCase() === "cloudflare" || r.headers.has("cf-ray");
  let page = "";
  // 520 and 524 reached the home (it answered badly, or slowly), whatever page Cloudflare puts in front: never its own refusal.
  const reachedHome = r.status === 520 || r.status === 524;
  if (viaCloudflare && r.status >= 400 && !reachedHome && !cloudflareStatus(r.status) && !r.headers.has("cf-mitigated")) page = await firstBytes(r, 65_536);
  else void r.body?.cancel().catch(() => {});
  // Cancelled while the body was read: it learned nothing, and a partial page is never classified.
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("cancelled");
  // The home answers any plain GET here 426, valid attempt or not: it's reachable, but that doesn't say why the connection didn't open.
  if (r.status === 426) return notOpened("The home answered, but the link's connection didn't open. This link command may have been used or expired (make a new one on the home), or something in front of the home doesn't pass WebSocket connections (ask whoever runs it).");
  if (r.status === 401 && r.headers.has("x-openrig-front-door")) return unreached(`A sign-in door in front of ${origin} refused the connection (HTTP 401)`, "Give its pass with --headers-file, or ask whoever runs that machine");
  if (r.status >= 300 && r.status < 400) {
    let to = ""; try { to = new URL(r.headers.get("location") ?? "", base).host; } catch { /* no usable location */ }
    return unreached(`${origin} sent the connection elsewhere (HTTP ${r.status}${to ? ` to ${to}` : ""}), often a sign-in page in front of it`, "Not followed. Ask whoever runs that machine, or give the door's pass with --headers-file");
  }
  if (viaCloudflare && r.status >= 400 && !reachedHome && (cloudflareStatus(r.status) || r.headers.has("cf-mitigated") || CLOUDFLARE_PAGE.test(page))) {
    // blocked: only Cloudflare's protection turning this computer away (its challenge, or a 403 block page: a WAF rule, a 1020). Its
    // 521-523 and 525-530 are Cloudflare failing to reach the home (down, its TLS, its tunnel), not this computer being turned away.
    const protection = r.headers.has("cf-mitigated") || (r.status === 403 && CLOUDFLARE_PAGE.test(page));
    const said = unreached(`${origin} refused the connection (HTTP ${r.status} from Cloudflare)`, "Try from another network, or ask whoever runs that machine");
    return protection ? { ...said, blocked: true as const } : said;
  }
  // Another answer may be the home's own: an older OpenRig without the link route (404), or one failing.
  return notOpened(`${origin} answered HTTP ${r.status} instead of the home's link, so the connection didn't open, and whether this link command was used isn't known. ${r.status === 404 ? "Check that OpenRig on the home is current" : "Ask whoever runs that machine"}, then try the same command again while it's under 10 minutes old, or make a new one on the home.`);
}
/** Cloudflare's own block or error page (a WAF block: "Attention Required! | Cloudflare", "Sorry, you have been blocked"; its error pages'
 *  cf-error-details), never an answer from the home that only passed through it. */
/** Cloudflare's own statuses for an origin it couldn't reach or talk to (521-523, 525-530). Not 520 (the origin answered with something
 *  Cloudflare couldn't read) or 524 (it connected to the origin and waited): both reached the home. */
const cloudflareStatus = (status: number) => (status >= 521 && status <= 523) || (status >= 525 && status <= 530);
/** At most `max` bytes of the body as text, then the rest cancelled: a front streaming a large page is never held whole. */
async function firstBytes(r: Response, max: number): Promise<string> {
  const reader = r.body?.getReader(); if (!reader) return "";
  const parts: Uint8Array[] = []; let n = 0;
  try {
    while (n < max) { const { done, value } = await reader.read(); if (done || !value) break; parts.push(value); n += value.byteLength; }
  } catch { /* what was read is enough */ } finally { void reader.cancel().catch(() => {}); }
  return Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, max).toString("utf8");
}
const CLOUDFLARE_PAGE = /Attention Required! \| Cloudflare|Sorry, you have been blocked|cf-error-details|cf-error-code|<title>[^<]*\| Cloudflare<\/title>/i;
const HOP_BY_HOP = new Set(["upgrade", "connection", "host", "keep-alive", "transfer-encoding", "te", "trailer", "proxy-connection",
  "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"]);

/** Dials an attempt and serves the home's pair client from this machine's own daemon; resolves with the outcome (and, approved, the
 *  machine's id at the home). `onCode` hears the pairing code the person approves on this machine. */
export function runAttemptDial(opts: { homeUrl: string; attempt: string; localUrl: string; signal?: AbortSignal; onEvent?: (e: string) => void; onCode?: (code: string) => void; deadlineMs?: number;
  /** A sign-in door in front of the home: its pass, from the headers file dial-home was given (read just before this dial). */
  headers?: Record<string, string>;
  /** For attemptRefusal's check when the connection never opens. Unset: the global fetch. */
  fetchImpl?: typeof fetch }): Promise<AttemptDialResult> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    const result: AttemptDialResult = { outcome: "closed" };
    try {
      ws = new (WebSocket as unknown as new (u: string, i: { headers: Record<string, string> }) => WebSocket)(`${opts.homeUrl.replace(/\/$/, "").replace(/^http/, "ws")}/api/reverse-channel/attempt/${encodeURIComponent(opts.attempt)}`, { headers: { ...(opts.headers ?? {}) } });
    } catch { resolve({ outcome: "failed" }); return; }
    const send = (f: object) => { try { ws.send(JSON.stringify(f)); } catch { /* gone */ } };
    // The home's word alone never links this machine: it's approved only when this machine's own daemon answered "approved" for the
    // pairing request this attempt made (the answer passes through here). Otherwise the home could say approved with no approval on this
    // machine, and this machine would start dialing it with its operator token.
    let pairId: string | null = null, approvedHere = false;
    // A home that goes silent never closes the socket: the attempt can't outlive its time at the home, so it ends here then too.
    const deadlineAt = Date.now() + (opts.deadlineMs ?? ATTEMPT_TTL_MS + 30_000);
    const deadline = setTimeout(() => { if (result.outcome === "closed") result.outcome = "expired"; opts.onEvent?.("the attempt's time ran out"); try { ws.close(); } catch { /* closing */ } resolve(result); }, opts.deadlineMs ?? ATTEMPT_TTL_MS + 30_000);
    (deadline as { unref?: () => void }).unref?.();
    ws.onmessage = async (e) => {
      let f: Record<string, unknown>; try { f = JSON.parse(String(e.data)); } catch { return; }
      if (f.t === "ping") return send({ t: "pong" });
      if (f.t === "attempt-done") {
        const said = String(f.status);
        if (said === "approved" && !approvedHere) { result.outcome = "failed"; delete result.hostId; opts.onEvent?.("the home said approved, but this machine didn't approve a pairing request in this attempt; nothing is saved"); return; }
        result.outcome = said; if (said === "approved" && typeof f.hostId === "string") result.hostId = f.hostId; opts.onEvent?.(`attempt done: ${result.outcome}`); return;
      }
      if (f.t !== "req") return;
      const method = String(f.method ?? "GET").toUpperCase(), path = String(f.path ?? "");
      if (!attemptAllows(method, path)) { opts.onEvent?.(`refused ${method} ${path}`); return send({ t: "res", id: f.id, status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "attempt_path_not_allowed" }) }); }
      opts.onEvent?.(`${method} ${path}`);
      try {
        const r = await fetch(`${opts.localUrl.replace(/\/$/, "")}${path}`, { method, headers: { "content-type": "application/json" }, ...(typeof f.body === "string" ? { body: f.body } : {}) });
        const body = await r.text();
        if (method === "POST") {
          let why = "";
          try { const j = JSON.parse(body) as { code?: unknown; pairId?: unknown; message?: unknown; error?: unknown }; if (typeof j.pairId === "string") { pairId = j.pairId; approvedHere = false; } if (typeof j.code === "string") { result.code = j.code; opts.onCode?.(j.code); }
            if (r.status !== 200) why = typeof j.message === "string" ? j.message : typeof j.error === "string" ? j.error : ""; } catch { /* not JSON */ }
          // A refusal with no reason this machine can read (not JSON, or no message) still used up the attempt: its status says so.
          if (r.status !== 200) result.why = (why || `Its pairing request answered HTTP ${r.status} with no reason given.`).slice(0, 1000);
        }
        if (method === "GET" && pairId && r.status === 200 && new URL(path, "http://machine.invalid").pathname === `/api/hosts/pair-request/${pairId}`) {
          try { if ((JSON.parse(body) as { status?: unknown }).status === "approved") approvedHere = true; } catch { /* not JSON: not an approval */ }
        }
        send({ t: "res", id: f.id, status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" }, body });
      } catch { send({ t: "res-err", id: f.id, neverConnected: true }); }
    };
    // A connection that never opened: say what answered instead (attemptRefusal), never just "closed". The check runs within the
    // attempt's own time: it never outlives the deadline above.
    let opened = false, ended = false;
    ws.onopen = () => { opened = true; };
    const end = () => {
      if (ended) return; ended = true; clearTimeout(deadline);
      const left = deadlineAt - Date.now();
      if (opened || result.outcome !== "closed" || opts.signal?.aborted || left <= 0) { resolve(result); return; }
      void attemptRefusal({ homeUrl: opts.homeUrl, attempt: opts.attempt, headers: opts.headers, signal: opts.signal, fetchImpl: opts.fetchImpl, timeoutMs: left })
        .then((r) => {
          opts.onEvent?.(`not connected: ${r.why}`);
          let home = opts.homeUrl; try { home = new URL(opts.homeUrl).host; } catch { /* as given */ }
          resolve({ ...result, outcome: r.outcome, why: r.why, ...(r.blocked ? { blocked: true as const, home } : {}) });
        }, () => resolve(result));
    };
    ws.onclose = end;
    ws.onerror = end;
    opts.signal?.addEventListener("abort", () => { try { ws.close(); } catch { /* closing */ } }, { once: true });
  });
}
