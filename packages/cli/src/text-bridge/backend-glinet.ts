// A GL.iNet 4.x router (or another unit with the same JSON-RPC API) with a cellular modem and a SIM.
//
// The API shape here comes from a working local script, not from a recorded device sample. Confirmed by that script:
// login (challenge, crypt, login), send_sms, and that the router's own sent messages carry no `type` while received ones
// do. NOT confirmed: the field names of a received message (sender, text, time, id), whether the router's id is stable,
// and how multipart texts appear. So the reader below accepts several likely field names; a redacted real sample is
// needed to confirm them before anyone relies on the event ids.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { BackendSendError, type InboundText, type TextBackend } from "./backend.js";
import { redactNumbers } from "./config.js";

export type CryptFn = (alg: string, salt: string, password: string) => Promise<string>;

/** `openssl passwd -<alg> -salt <salt> -stdin`, with the password on stdin (never in argv, where `ps` would show it). */
export function opensslPasswdCrypt(alg: string, salt: string, password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("openssl", ["passwd", `-${alg}`, "-salt", salt, "-stdin"], { timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`openssl passwd failed: ${String(stderr).trim() || error.message}`));
        return;
      }
      const crypt = String(stdout).split("\n")[0]?.trim() ?? "";
      if (!crypt) reject(new Error("openssl passwd printed nothing"));
      else resolve(crypt);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(`${password}\n`);
  });
}

export interface GlinetBackendOptions {
  url: string;
  username: string;
  /** Read when logging in, so a changed password file takes effect at the next login. */
  password: () => string;
  bus: string;
  fetchImpl?: typeof fetch;
  crypt?: CryptFn;
  /** Login and list requests. */
  timeoutMs?: number;
  /** A send: the router waits up to 60 s for the modem, so this must be longer. */
  sendTimeoutMs?: number;
}

class RpcError extends Error {
  constructor(message: string, readonly definite: boolean, readonly auth: boolean) {
    super(message);
  }
}

const NOT_REACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function firstField(m: Record<string, unknown>, names: string[]): string | null {
  for (const name of names) {
    const v = m[name];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** An ISO send time only when the router's time can't be misread: epoch seconds or milliseconds, or an ISO time with a
 *  zone. A zoneless "2026-12-17 10:00:00" could be any zone, so it gives no sentAt rather than a wrong one. */
function isoFromRouterTime(raw: string | null): string | null {
  if (!raw) return null;
  const t = raw.trim();
  if (/^\d{9,13}$/.test(t)) {
    const n = Number(t);
    return new Date(t.length <= 10 ? n * 1000 : n).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/i.test(t) && !Number.isNaN(Date.parse(t))) return new Date(t).toISOString();
  return null;
}

/** Read one received message, tolerating the field names a router of this kind might use (unconfirmed, see above). */
export function readGlinetMessage(m: Record<string, unknown>): InboundText | null {
  const from = firstField(m, ["phone_number", "sender", "from"]);
  const textField = ["body", "text", "content"].find((name) => typeof m[name] === "string");
  if (!from || !textField) return null;
  const time = firstField(m, ["date", "time", "timestamp"]);
  return {
    // `index` is deliberately NOT read as the id: a storage slot can be reused by a later message, and a reused id would
    // make a new reply look like one already forwarded. The index only feeds a derived id.
    id: firstField(m, ["id", "sms_id", "msg_id"]),
    from,
    text: m[textField] as string,
    time,
    index: firstField(m, ["index"]),
    sentAt: isoFromRouterTime(time),
  };
}

export function createGlinetBackend(opts: GlinetBackendOptions): TextBackend & { login(): Promise<void> } {
  const endpoint = `${opts.url.replace(/\/+$/, "")}/rpc`;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const crypt = opts.crypt ?? opensslPasswdCrypt;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const sendTimeoutMs = opts.sendTimeoutMs ?? 75_000;
  let sid: string | null = null;
  let seq = 0;
  /** The shapes of unreadable messages already noted: each is noted once a run, not at every poll. */
  const notedShapes = new Set<string>();

  const rpc = async (method: string, params: unknown, timeout: number): Promise<unknown> => {
    seq += 1;
    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: seq, method, params }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      const code = ((error as { cause?: { code?: string } }).cause?.code) ?? (error as NodeJS.ErrnoException).code ?? "";
      // Refused or unroutable: the request never reached the router. Anything else (a timeout, a dropped connection)
      // may have been after the router acted.
      throw new RpcError(`the router didn't answer ${method} (${code || (error as Error).message})`, NOT_REACHED_CODES.has(code), false);
    }
    let text: string;
    try {
      text = await res.text();
    } catch (error) {
      throw new RpcError(`the router's answer to ${method} was cut off (${(error as Error).message})`, false, false);
    }
    if (res.status === 401 || res.status === 403) throw new RpcError(`the router refused ${method} (HTTP ${res.status})`, true, true);
    if (!res.ok) throw new RpcError(`the router answered ${method} with HTTP ${res.status}`, false, false);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new RpcError(`the router's answer to ${method} was not JSON`, false, false);
    }
    if (!isObj(payload)) throw new RpcError(`the router's answer to ${method} was not a JSON-RPC object`, false, false);
    if (isObj(payload.error)) {
      const code = typeof payload.error.code === "number" ? payload.error.code : null;
      const message = typeof payload.error.message === "string" ? payload.error.message : "error";
      // -32000 "Access denied" is the router's answer to a missing or expired session.
      const auth = code === -32000 || /access denied|unauthori[sz]ed|session/i.test(message);
      throw new RpcError(`the router refused ${method} (${code ?? "?"}: ${message})`, true, auth);
    }
    return payload.result;
  };

  const login = async (): Promise<void> => {
    sid = null;
    const challenge = await rpc("challenge", { username: opts.username }, timeoutMs);
    if (!isObj(challenge)) throw new RpcError("the router's login challenge was empty", true, false);
    const alg = String(challenge.alg ?? "");
    const salt = String(challenge.salt ?? "");
    const nonce = String(challenge.nonce ?? "");
    if (!/^[A-Za-z0-9]+$/.test(alg) || !salt || !nonce) throw new RpcError("the router's login challenge had no alg, salt or nonce", true, false);
    const method = typeof challenge["hash-method"] === "string" && challenge["hash-method"] ? challenge["hash-method"] : "md5";
    let hash: string;
    try {
      const crypted = await crypt(alg, salt, opts.password());
      hash = createHash(method).update(`${opts.username}:${crypted}:${nonce}`).digest("hex");
    } catch (error) {
      throw new RpcError(`couldn't compute the router login (${(error as Error).message})`, true, false);
    }
    const result = await rpc("login", { username: opts.username, hash }, timeoutMs);
    if (!isObj(result) || typeof result.sid !== "string" || !result.sid) throw new RpcError("the router's login answer had no session id", true, false);
    sid = result.sid;
  };

  /** A failed login means the modem call was never made, so for a send it is a definite "not sent". */
  const loginBeforeCall = async (): Promise<void> => {
    try {
      await login();
    } catch (error) {
      if (error instanceof RpcError) throw new RpcError(error.message, true, error.auth);
      throw error;
    }
  };

  /** One modem call, logging in first when needed and once more if the router says the session isn't valid. */
  const call = async (fn: string, args: Record<string, unknown>, timeout: number): Promise<unknown> => {
    if (!sid) await loginBeforeCall();
    try {
      return await rpc("call", [sid, "modem", fn, args], timeout);
    } catch (error) {
      if (!(error instanceof RpcError) || !error.auth) throw error;
      await loginBeforeCall();
      return await rpc("call", [sid, "modem", fn, args], timeout);
    }
  };

  return {
    kind: "glinet",
    login,
    async send(to: string, body: string): Promise<void> {
      let result: unknown;
      try {
        result = await call("send_sms", { bus: opts.bus, phone_number: to, body, timeout: 60 }, sendTimeoutMs);
      } catch (error) {
        const definite = error instanceof RpcError ? error.definite : false;
        throw new BackendSendError(redactNumbers((error as Error).message), definite);
      }
      // Accepted: an empty list, or an object with no error code (0 is read as no error).
      if (Array.isArray(result)) return;
      if (isObj(result)) {
        if (result.err_code === undefined || result.err_code === null || result.err_code === 0) return;
        const msg = typeof result.err_msg === "string" ? `: ${redactNumbers(result.err_msg)}` : "";
        throw new BackendSendError(`the router refused the text (err_code ${String(result.err_code)}${msg})`, true);
      }
      throw new BackendSendError("the router's answer to send_sms had an unknown shape; it may or may not have sent", false);
    },
    async listInbound(note?: (line: string) => void): Promise<InboundText[]> {
      const result = await call("get_sms_list", { bus: opts.bus }, timeoutMs);
      const list = isObj(result) && Array.isArray(result.list) ? result.list : Array.isArray(result) ? result : null;
      if (!list) throw new Error("the router's message list had no list");
      const out: InboundText[] = [];
      for (const m of list) {
        // The router's own sent messages have no `type`; received ones do.
        if (isObj(m) && (m.type === undefined || m.type === null)) continue;
        const read = isObj(m) ? readGlinetMessage(m) : null;
        if (read) {
          out.push(read);
          continue;
        }
        // A received message this reader can't read stays on the router, unforwarded. Say so, naming its fields (never
        // their values, which hold the number and the words), since the field names come from no recorded device sample.
        const shape = isObj(m) ? Object.keys(m).sort().join(", ") : `a ${Array.isArray(m) ? "list" : typeof m}`;
        if (notedShapes.has(shape)) continue;
        notedShapes.add(shape);
        note?.(`a received message on the router wasn't forwarded: it has no sender and text under the field names this bridge reads (${isObj(m) ? `its fields: ${redactNumbers(shape)}` : `it is ${shape}, not an object`}). It stays on the router; a redacted sample of one would let the reader learn this shape`);
      }
      return out;
    },
  };
}
