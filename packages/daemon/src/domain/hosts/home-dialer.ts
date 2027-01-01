// The machine's side of a reverse link: this daemon dials its home and holds the channel, with no sidecar and nothing for the
// person to keep running. `rig host dial-home <home> --attempt <id>` asks this daemon to pair over the home's attempt connection; on
// approval it saves where home is (dial-home.json under the OpenRig home: the home's URL and this machine's id there, no secret) and
// starts the dialer, which then starts with this daemon every time. The credential is this machine's link token (createLinkToken): the
// pairing grant the home holds. `--remove` stops it and forgets the file. A home behind a sign-in door also needs the door's pass on
// every dial: `--headers-file <path>` names a private file of `Name: value` lines (the same format and reader as a host's headers_file),
// read again for the attempt and for every dial and refusal check. dial-home.json keeps only its path, never what's in it.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, mkdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomBytes } from "node:crypto";
import { getOpenRigHome } from "../../openrig-compat.js";
import { createPrivateTextFileAsync } from "../private-text-file.js";
import { readHostHeaders } from "./host-headers.js";
import { runReverseChannelDialer, type DialerEvent } from "./reverse-channel.js";
import { runAttemptDial, type AttemptDialResult } from "./reverse-attempt.js";

/** homeHostId: the home's own self id, read from its /healthz when the channel opens, so a reply line naming the home can tell
 *  that it's this machine's home (reply-route-hint.ts). Absent until the first connection after linking. */
export interface DialHomeConfig { homeUrl: string; hostId: string; pairedAt: string; headersFile?: string; homeHostId?: string }
export type DialHomeState =
  | { state: "off" }
  | { state: "linking"; homeUrl: string; code: string | null; since: string; attempt: string }
  | { state: "connecting"; homeUrl: string; hostId: string; since: string }
  | { state: "connected"; homeUrl: string; hostId: string; since: string }
  // reason: why the last dial didn't hold, when it was the home's sign-in door (refused the pass, or redirected), not an unreachable home.
  | { state: "waiting"; homeUrl: string; hostId: string; nextDialAt: string; failures: number; reason?: "door" | "redirect" }
  | { state: "refused"; homeUrl: string; hostId: string; at: string; nextDialAt: string }
  | { state: "no-token"; homeUrl: string; hostId: string };

/** What a machine started without an operator token needs before it can link: the token for OpenRig and for the terminal that runs
 *  the link command, in one remedy. Said before any dial, so the home's link attempt is still unused. */
export const NO_OPERATOR_TOKEN_TO_LINK = "OpenRig on this machine runs without an operator token (OPENRIG_AUTH_BEARER_TOKEN). Linking hands that "
  + "token to the home, so OpenRig needs one, and the terminal that links and approves needs the same one. Make one with "
  + "openssl rand -hex 32 and use that value below. If a systemd or launchd service starts OpenRig (rig daemon status says Starts at login: "
  + "yes), give it the token through that service, not from a shell: in this terminal, export OPENRIG_AUTH_BEARER_TOKEN=<that value>, then "
  + "run rig daemon startup on, which records this terminal's environment for the service and restarts OpenRig through it. "
  + "Otherwise, in this terminal: export OPENRIG_AUTH_BEARER_TOKEN=<that value>, then rig daemon stop, then rig start, and keep the export "
  + "in your shell profile so later starts have it. Either way, export the same value in the terminal that runs this link command, "
  + "then run it again here.";
/** Said with any refusal before a dial. It speaks for this run only: whether the command was used earlier, here or elsewhere, isn't
 *  known on this machine. */
export const LINK_ATTEMPT_UNSPENT = "This run sent nothing to the home, so it didn't use the link command. Once that's done, run the same command again "
  + "if it's still unused and under 10 minutes old; otherwise make a new one on the home.";

/** Where this machine's link token comes from: OPENRIG_AUTH_BEARER_TOKEN, the file OpenRig made for linking, or nowhere yet (the next
 *  link makes the file). */
export type LinkTokenSource = "environment" | "file" | "made-at-link";

/** This machine's link token: what it hands a home when its person approves pairing, and presents when it dials that home. */
export interface LinkToken {
  /** The token now: OPENRIG_AUTH_BEARER_TOKEN when the daemon started with one, else the file's, read on each call; null when neither. */
  current(): string | null;
  source(): LinkTokenSource;
  /** Makes the file when there's no token yet (a link's first need). Never replaces a file that's there. */
  make(): Promise<{ ok: true } | { ok: false; why: string }>;
}

/** The link token file, in the OpenRig home's secrets folder beside the tokens pairing stores for other machines. */
export function linkTokenFile(home: string = getOpenRigHome()): string {
  return join(home, "secrets", "link-token");
}

/** This machine's link token, from the environment token the daemon started with or else its file (made by `make()`, 0600, exclusive).
 *  It's only the link's grant: the routes' bearer check keeps the environment's token, so the file changes nobody's access here. If
 *  OPENRIG_AUTH_BEARER_TOKEN is later set to a different value, it wins, and a home that holds the file's token needs a new link. */
export function createLinkToken(envToken: string | null, home: () => string = getOpenRigHome): LinkToken {
  const read = (): string | null => { try { return readFileSync(linkTokenFile(home()), "utf8").trim() || null; } catch { return null; } };
  return {
    current: () => envToken || read(),
    source: () => (envToken ? "environment" : read() ? "file" : "made-at-link"),
    make: async () => {
      if (envToken || read()) return { ok: true };
      const file = linkTokenFile(home());
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        // Written whole in a private staging file, then linked into place: link() refuses a file that's there, and the file only
        // ever appears complete, so a concurrent make() that loses the race reads the winner's token, never an empty file.
        const staging = `${file}.${randomBytes(8).toString("hex")}.staging`;
        const token = `${randomBytes(32).toString("hex")}\n`;
        await createPrivateTextFileAsync(staging, token);
        try { await link(staging, file); }
        catch (error) {
          // A volume without hard links (as seat-recap-store.ts allows): main's exclusive create, race and all.
          if (!["EOPNOTSUPP", "ENOTSUP", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await createPrivateTextFileAsync(file, token);
        } finally { await unlink(staging).catch(() => {}); }
        return { ok: true };
      } catch (error) {
        // Made meanwhile by another link: that one is used. One that's there but unreadable is said, never replaced: it may hold the
        // token an earlier link handed a home, so the words don't send the person to remove it.
        if (read()) return { ok: true };
        return { ok: false, why: (error as NodeJS.ErrnoException).code === "EEXIST"
          ? `${file} is there, but OpenRig can't read a token from it. If it's unreadable, make it readable by the user OpenRig runs as; `
            + "if it's empty, remove it. Then run the same command again. Removing a file that holds a token, or setting a different "
            + "OPENRIG_AUTH_BEARER_TOKEN, means any home that already holds that token needs linking again."
          : `OpenRig couldn't make this machine's link token at ${file} (${(error as Error).message}).` };
      }
    },
  };
}

const HOME_URL = /^https?:\/\/[^\s/?#@]{1,260}(\/[^\s?#]*)?$/;
const HOST_ID = /^[A-Za-z0-9._-]{1,200}$/;
const IDLE_MS = 45_000;   // the home pings every 15 s: three missed pings and this side redials

/** This machine's saved link (dial-home.json under the OpenRig home), or null when there's none or it can't be read. */
export function loadDialHomeConfig(home: () => string = getOpenRigHome): DialHomeConfig | null {
  try {
    const c = JSON.parse(readFileSync(join(home(), "dial-home.json"), "utf8")) as Partial<DialHomeConfig>;
    return typeof c.homeUrl === "string" && HOME_URL.test(c.homeUrl) && typeof c.hostId === "string" && c.hostId
      ? { homeUrl: c.homeUrl, hostId: c.hostId, pairedAt: String(c.pairedAt ?? ""), ...(typeof c.headersFile === "string" && isAbsolute(c.headersFile) ? { headersFile: c.headersFile } : {}),
        ...(typeof c.homeHostId === "string" && HOST_ID.test(c.homeHostId) ? { homeHostId: c.homeHostId } : {}) } : null;
  } catch { return null; }
}

/** Where frames from the home are delivered on this machine : OPENRIG_REVERSE_ENTRANCE, which a sign-in door's setup
 *  writes beside OPENRIG_BIND_HOST=127.0.0.1, names the door's own daemon listener (default http://127.0.0.1:9441), so a request from
 *  the home passes the same door as any other request. Unset: this daemon's own listener, as before. Set, it's used or nothing is: an
 *  address that isn't http on a loopback host serves nothing (never a fallback to the daemon's own listener), and with the door
 *  stopped a frame is refused there, which the home already reports as not reached and not sent. */
export type ReverseEntrance = { kind: "listener" } | { kind: "door"; url: string } | { kind: "invalid"; why: string };
export function reverseEntrance(raw: string | undefined): ReverseEntrance {
  if (raw === undefined || raw.trim() === "") return { kind: "listener" };
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { kind: "invalid", why: "OPENRIG_REVERSE_ENTRANCE isn't a URL" }; }
  const loop = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname);
  if (u.protocol !== "http:" || !loop || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
    return { kind: "invalid", why: "OPENRIG_REVERSE_ENTRANCE must be http:// on this machine's loopback address, with no path (a sign-in door's daemon listener, such as http://127.0.0.1:9441)" };
  }
  return { kind: "door", url: `http://${u.host}` };
}

export interface HomeDialerDeps {
  home?: () => string;
  /** This machine's link token: the pairing grant. A function is read at each start and link (LinkToken.current), so a token made
   *  after this daemon started is used without a restart. */
  token: string | null | (() => string | null);
  /** Where this daemon answers locally, once it listens (or a sign-in door's daemon listener: reverseEntrance). */
  localUrl: () => string | null;
  /** Why there's no local address to serve, when it isn't just "not listening yet" (an OPENRIG_REVERSE_ENTRANCE this can't use). */
  localProblem?: () => string | null;
  /** This daemon's own listener, for a link attempt's pairing requests (create and read the pair request this machine's own person
   *  approves). They come before pairing, when the home holds no pass for this machine's sign-in door, so they go to the daemon
   *  itself even when the home's frames go through a door (localUrl). Unset: localUrl. */
  ownUrl?: () => string | null;
  now?: () => number;
  /** For reading the home's /healthz once the channel opens (learnHomeHostId). Unset: the global fetch. */
  fetch?: typeof fetch;
  dial?: typeof runReverseChannelDialer;
  attemptDial?: typeof runAttemptDial;
  log?: (line: string) => void;
}

export class HomeDialer {
  private running: AbortController | null = null;
  private current: DialHomeState = { state: "off" };
  private lastLink: { outcome: string; at: string; attempt: string; why?: string; blocked?: true; home?: string } | null = null;
  private socket: WebSocket | null = null;
  constructor(private readonly deps: HomeDialerDeps) {}
  private now() { return (this.deps.now ?? Date.now)(); }
  private token() { return typeof this.deps.token === "function" ? this.deps.token() : this.deps.token; }
  private iso(t = this.now()) { return new Date(t).toISOString(); }
  private file() { return join((this.deps.home ?? getOpenRigHome)(), "dial-home.json"); }

  config(): DialHomeConfig | null {
    return loadDialHomeConfig(this.deps.home ?? getOpenRigHome);
  }

  /** Reads the home's self id from its /healthz once the channel is open, and keeps it in dial-home.json when it's new. The door's
   *  pass goes with it, a redirect isn't followed, and any failure keeps what was saved: the reply line then stays as sent. */
  private async learnHomeHostId(ac: AbortController, c: DialHomeConfig): Promise<void> {
    try {
      const url = new URL("healthz", c.homeUrl.endsWith("/") ? c.homeUrl : `${c.homeUrl}/`);
      const res = await (this.deps.fetch ?? fetch)(url, { redirect: "manual", signal: AbortSignal.any([ac.signal, AbortSignal.timeout(5_000)]),
        ...(c.headersFile ? { headers: this.doorHeaders(c.headersFile)() } : {}) });
      if (!res.ok) return;
      const id = ((await res.json()) as { selfHostId?: unknown }).selfHostId;
      if (typeof id !== "string" || !HOST_ID.test(id) || this.running !== ac || ac.signal.aborted) return;
      const now = this.config();
      // Only the link this connection belongs to is updated; a newer link or a removal since then is left as it is.
      if (!now || now.homeUrl !== c.homeUrl || now.hostId !== c.hostId || now.homeHostId === id) return;
      const tmp = `${this.file()}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ ...now, homeHostId: id } satisfies DialHomeConfig, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.file());
    } catch { /* kept as it was: the reply line stays as sent */ }
  }

  status(): DialHomeState & { lastLink?: { outcome: string; at: string; attempt: string; why?: string; blocked?: true; home?: string }; bufferedBytes?: number } {
    // What the channel holds that the home hasn't taken yet (the socket's own send buffer): the measure of a link slower than this
    // machine's answers.
    const buffered = this.current.state === "connected" && this.socket ? this.socket.bufferedAmount : undefined;
    return { ...this.current, ...(this.lastLink ? { lastLink: this.lastLink } : {}), ...(buffered !== undefined ? { bufferedBytes: buffered } : {}) };
  }

  /** Starts the dialer from the saved file, if there is one (at daemon start, and after a link). */
  start(): void {
    const c = this.config();
    if (!c || this.running) return;
    const token = this.token();
    if (!token) { this.current = { state: "no-token", homeUrl: c.homeUrl, hostId: c.hostId }; this.deps.log?.("[dial-home] not dialing: this machine has no link token (OPENRIG_AUTH_BEARER_TOKEN, or the file linking made), so it has no grant to present; link it again"); return; }
    const localUrl = this.deps.localUrl();
    if (!localUrl) { const why = this.deps.localProblem?.(); if (why) this.deps.log?.(`[dial-home] not dialing: ${why}`); return; }
    const ac = new AbortController();
    this.running = ac;
    this.current = { state: "connecting", homeUrl: c.homeUrl, hostId: c.hostId, since: this.iso() };
    const onEvent = (e: DialerEvent) => {
      if (this.running !== ac || ac.signal.aborted) return;
      if (e.kind === "open") {
        this.current = { state: "connected", homeUrl: c.homeUrl, hostId: c.hostId, since: this.iso() };
        void this.learnHomeHostId(ac, c);
      }
      else if (e.kind === "closed") {
        const next = this.iso(this.now() + e.delayMs);
        this.current = e.refused ? { state: "refused", homeUrl: c.homeUrl, hostId: c.hostId, at: this.iso(), nextDialAt: next }
          : { state: "waiting", homeUrl: c.homeUrl, hostId: c.hostId, nextDialAt: next, failures: e.failures, ...(e.reason ? { reason: e.reason } : {}) };
      }
    };
    void (this.deps.dial ?? runReverseChannelDialer)({ homeUrl: c.homeUrl, hostId: c.hostId, token, localUrl, signal: ac.signal, idleTimeoutMs: IDLE_MS, onEvent,
      ...(c.headersFile ? { headers: this.doorHeaders(c.headersFile) } : {}),
      onSocket: (ws) => { if (this.running === ac && !ac.signal.aborted) this.socket = ws; } })
      .finally(() => { if (this.running === ac) { this.running = null; this.current = { state: "off" }; } });
  }

  /** The door's headers, read from the file at each call (a renewed pass is used at the next dial); an unreadable file sends none and says
   *  why once per problem, and the door's refusal then shows as a dial that waits and tries again. */
  private doorHeaders(file: string): () => Record<string, string> {
    let said = "";
    return () => {
      const r = readHostHeaders({ id: "dial-home", headers_file: file });
      if (r.ok) { said = ""; return r.headers; }
      if (r.detail !== said) { said = r.detail; this.deps.log?.(`[dial-home] ${r.detail}: dialing without the door's pass`); }
      return {};
    };
  }

  stop(): void {
    if (this.current.state === "linking") this.lastLink = { outcome: "closed", at: this.iso(), attempt: this.current.attempt };
    this.running?.abort();
    this.running = null;
    this.socket = null;
    this.current = { state: "off" };
  }

  /** Stops dialing and forgets where home is. */
  remove(): boolean {
    this.stop();
    const had = existsSync(this.file());
    rmSync(this.file(), { force: true });
    return had;
  }

  /** Pairs over the home's attempt connection; on approval saves the file and starts the dialer. Resolves with the outcome. */
  link(homeUrl: string, attempt: string, opts: { headersFile?: string } = {}): Promise<AttemptDialResult> {
    if (!HOME_URL.test(homeUrl)) throw new Error("the home's address must be an http(s) URL");
    const headersFile = opts.headersFile;
    if (headersFile !== undefined && (!headersFile || !isAbsolute(headersFile))) throw new Error("the headers file needs an absolute path");
    // Read now, so a file that can't be used says so before an attempt is spent.
    const headers = headersFile ? readHostHeaders({ id: "dial-home", headers_file: headersFile }) : { ok: true as const, headers: {} };
    if (!headers.ok) throw new Error(headers.detail);
    if (!/^[A-Za-z0-9_-]{22}$/.test(attempt)) throw new Error("that isn't an attempt id from the home (22 letters, digits, '-' or '_')");
    if (this.current.state === "linking") throw new Error("already linking; wait for that to finish");
    if (!this.token()) throw new Error(NO_OPERATOR_TOKEN_TO_LINK);
    const localUrl = this.deps.localUrl();
    if (!localUrl) throw new Error(this.deps.localProblem?.() ?? "this daemon isn't listening yet");
    const pairingUrl = this.deps.ownUrl ? this.deps.ownUrl() : localUrl;
    if (!pairingUrl) throw new Error("this daemon isn't listening yet");
    this.stop();
    const ac = new AbortController();
    this.running = ac;
    this.current = { state: "linking", homeUrl, code: null, since: this.iso(), attempt };
    return (async () => {
      try {
        const result = await (this.deps.attemptDial ?? runAttemptDial)({ homeUrl, attempt, localUrl: pairingUrl, signal: ac.signal, ...(headersFile ? { headers: headers.headers } : {}),
          onCode: (code) => { if (this.running === ac && !ac.signal.aborted && this.current.state === "linking") this.current = { ...this.current, code }; } });
        // Remove or a newer link owns the state now; this earlier approval must not recreate its saved link.
        if (this.running !== ac || ac.signal.aborted) return { outcome: "closed" };
        if (result.outcome === "approved" && result.hostId) {
          const tmp = `${this.file()}.${randomBytes(4).toString("hex")}.tmp`;
          writeFileSync(tmp, `${JSON.stringify({ homeUrl, hostId: result.hostId, pairedAt: this.iso(), ...(headersFile ? { headersFile } : {}) } satisfies DialHomeConfig, null, 2)}\n`, { mode: 0o600 });
          renameSync(tmp, this.file());
        }
        this.lastLink = { outcome: result.outcome, at: this.iso(), attempt, ...(result.why && result.outcome !== "approved" ? { why: result.why } : {}),
          ...(result.blocked ? { blocked: true as const, ...(result.home ? { home: result.home } : {}) } : {}) };
        this.running = null;
        this.current = { state: "off" };
        this.start(); // A refused attempt leaves an earlier saved link as it was.
        return result;
      } catch (error) {
        if (this.running !== ac || ac.signal.aborted) return { outcome: "closed" };
        this.running = null;
        this.lastLink = { outcome: "failed", at: this.iso(), attempt };
        this.current = { state: "off" };
        this.start();
        throw error;
      }
    })();
  }
}
