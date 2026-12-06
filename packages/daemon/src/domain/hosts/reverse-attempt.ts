// Pairing a machine the home can't reach: over a short-lived connection the machine opens to the home, the home runs today's pair
// client. Correlation, not authority: the attempt id only matches the incoming connection to the owner's attempt. The authority is
// today's, in exactly two places: the home's owner starts the attempt (operator bearer), and the machine's person approves the pairing
// request on the machine (/api/hosts/pair-decision). The token leaves the machine only on the first decided read of
// /api/hosts/pair-request/:id, as today, and only those two pairing paths cross an attempt connection.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context, Hono, Next } from "hono";
import { constantTimeEqual } from "../../middleware/auth-bearer-token.js";
import { recordPairedToken, removePairedToken } from "./paired-token.js";
import { addHostEntry, replaceReversePairingCredential } from "./hosts-registry-writer.js";
import { allRegistryEntries, loadHostRegistry, defaultHostRegistryPath, isReverseEntry } from "./hosts-registry-reader.js";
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

  /** A new attempt for `hostId`: a fresh id, or one a machine that dials in already holds (pairing it again). */
  create(hostId: string, requester: string): Attempt {
    if (!HOST_ID.test(hostId) || hostId === "local") throw new Error("a host id the registry takes (letters, digits, '.', '_', '-'; not 'local')");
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

  /** The token file and the reverse entry, as /pair/:id stores an http host's. A first pairing creates the file exclusively; pairing a
   *  machine that dials in again replaces its file (written beside it, then renamed over), and only now, after its person approved. */
  private store(a: Attempt, token: string): void {
    const dir = join(this.home(), "secrets"), file = join(dir, `host-${a.hostId}.token`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const registryPath = (this.deps.registryPath ?? defaultHostRegistryPath)();
    const loaded = loadHostRegistry(registryPath);
    const existing = loaded.ok ? allRegistryEntries(loaded.registry).find((e) => e.id === a.hostId) : undefined;
    if (existing && !isReverseEntry(existing)) { a.status = "failed"; a.why = `'${a.hostId}' became another machine's id while waiting`; this.note(a, `entry refused: ${a.why}`); return; }
    if (existing || existsSync(file)) {
      const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
      // The new grant is pairing's file now: its marker names these bytes, so Forget retires it (paired-token.ts). The old grant is
      // already replaced, so a marker that can't be written is noted, never undone: Forget then leaves the file, the safe side.
      try { recordPairedToken(file); } catch (err) { this.note(a, `the token file's ownership marker wasn't written (${(err as Error).message}); Forget will leave it`); }
      if (existing) {
        const changed = replaceReversePairingCredential(a.hostId, file, registryPath);
        if (!changed.ok) { a.status = "failed"; a.why = changed.error; this.note(a, `entry refused: ${changed.error}`); return; }
      } else {
        const added = addHostEntry({ id: a.hostId, transport: "reverse", bearer_file: file, notes: `paired over an attempt connection ${new Date(this.now()).toISOString().slice(0, 10)}` }, registryPath);
        if (!added.ok) { a.status = "failed"; a.why = added.error; this.note(a, `entry refused: ${added.error}`); return; }
      }
      a.status = "approved"; this.note(a, "token file replaced; the machine dials in with its new grant");
      return;
    }
    writeFileSync(file, `${token}\n`, { mode: 0o600, flag: "wx" });
    // Ownership, recorded as part of pairing (as /pair/:id does): without the marker the pairing isn't finished, and its own file goes.
    try { recordPairedToken(file); } catch (err) {
      rmSync(file, { force: true }); a.status = "failed"; a.why = `the token file's ownership marker couldn't be written: ${(err as Error).message}`; this.note(a, a.why); return;
    }
    const added = addHostEntry({ id: a.hostId, transport: "reverse", bearer_file: file, notes: `paired over an attempt connection ${new Date(this.now()).toISOString().slice(0, 10)}` }, registryPath);
    if (!added.ok) { removePairedToken(file); a.status = "failed"; a.why = added.error; this.note(a, `entry refused: ${added.error}`); return; }
    a.status = "approved"; this.note(a, "token file and reverse entry written");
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

export interface AttemptDialResult { outcome: string; hostId?: string; code?: string }

/** Dials an attempt and serves the home's pair client from this machine's own daemon; resolves with the outcome (and, approved, the
 *  machine's id at the home). `onCode` hears the pairing code the person approves on this machine. */
export function runAttemptDial(opts: { homeUrl: string; attempt: string; localUrl: string; signal?: AbortSignal; onEvent?: (e: string) => void; onCode?: (code: string) => void }): Promise<AttemptDialResult> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    const result: AttemptDialResult = { outcome: "closed" };
    try {
      ws = new (WebSocket as unknown as new (u: string, i: object) => WebSocket)(`${opts.homeUrl.replace(/\/$/, "").replace(/^http/, "ws")}/api/reverse-channel/attempt/${encodeURIComponent(opts.attempt)}`, {});
    } catch { resolve({ outcome: "failed" }); return; }
    const send = (f: object) => { try { ws.send(JSON.stringify(f)); } catch { /* gone */ } };
    ws.onmessage = async (e) => {
      let f: Record<string, unknown>; try { f = JSON.parse(String(e.data)); } catch { return; }
      if (f.t === "ping") return send({ t: "pong" });
      if (f.t === "attempt-done") { result.outcome = String(f.status); if (typeof f.hostId === "string") result.hostId = f.hostId; opts.onEvent?.(`attempt done: ${result.outcome}`); return; }
      if (f.t !== "req") return;
      const method = String(f.method ?? "GET").toUpperCase(), path = String(f.path ?? "");
      if (!attemptAllows(method, path)) { opts.onEvent?.(`refused ${method} ${path}`); return send({ t: "res", id: f.id, status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "attempt_path_not_allowed" }) }); }
      opts.onEvent?.(`${method} ${path}`);
      try {
        const r = await fetch(`${opts.localUrl.replace(/\/$/, "")}${path}`, { method, headers: { "content-type": "application/json" }, ...(typeof f.body === "string" ? { body: f.body } : {}) });
        const body = await r.text();
        if (method === "POST") { try { const code = (JSON.parse(body) as { code?: unknown }).code; if (typeof code === "string") { result.code = code; opts.onCode?.(code); } } catch { /* not JSON */ } }
        send({ t: "res", id: f.id, status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" }, body });
      } catch { send({ t: "res-err", id: f.id, neverConnected: true }); }
    };
    ws.onclose = () => resolve(result);
    ws.onerror = () => resolve(result);
    opts.signal?.addEventListener("abort", () => { try { ws.close(); } catch { /* closing */ } }, { once: true });
  });
}
