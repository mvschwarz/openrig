// The local Studio Files service, for the roots this machine's Studio keeps.
//
// A root Studio serves is saved through Studio, so its history (Studio's Git, its saved copies) stays in one place and
// every save becomes a version under the person who made it. Core reaches the service over the unix socket the
// `files.studio_socket` setting names; whoever can open that socket is trusted, as for Studio itself. Studio's only
// request check is a loopback Host and, for a browser write, a same-origin one, so Core speaks as a local client that
// isn't a browser: Host 127.0.0.1 and no Origin, with JSON bodies and absolute paths inside Studio's own roots.
//
// Which roots Studio serves is Studio's answer (`GET /api/files/roots`), asked when it matters. Its last good answer is
// kept only to tell an ordinary root from one of Studio's while Studio isn't answering: Studio's roots change only when
// Studio restarts, and a restarted Studio answers.
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AllowlistRoot } from "./path-safety.js";

/** Studio's roots answer, read for a roots listing: short, so a stuck service doesn't hold up the folder list. */
export const STUDIO_FILES_ROOTS_TIMEOUT_MS = 2_000;
export const STUDIO_FILES_READ_TIMEOUT_MS = 5_000;
/** A save: Studio may commit it to its history before it answers. With the roots answer (at most 2 s) it stays inside a
 *  forwarding machine's 10 s save deadline (READ_THROUGH_WRITE_TIMEOUT_MS), so this machine's own answer gets back first. */
export const STUDIO_FILES_WRITE_TIMEOUT_MS = 7_000;

/** Studio answered: its status, type and body, passed on unchanged. */
export interface StudioFilesAnswer { ok: true; status: number; contentType: string; body: Buffer }
/** Studio didn't answer. `not_sent`: the socket was never reached (missing, refused, not ours to open), so nothing
 *  happened there. `indeterminate`: the request may have reached Studio, so a save may have landed. */
export interface StudioFilesFailure { ok: false; outcome: "not_sent" | "indeterminate"; detail: string }
export type StudioFilesResult = StudioFilesAnswer | StudioFilesFailure;

/** The roots Studio serves, as it spelled them, and the ones it keeps in history (null: its answer has no such list). */
export interface StudioRoots { roots: string[]; versioned: string[] | null }

export interface StudioServedRoot {
  /** Studio's own spelling of the root folder, so a path built on it is inside Studio's root as Studio declared it. */
  studioRoot: string;
  versioned: boolean | null;
}

export class StudioFilesClient {
  /** Studio's last good roots answer since this daemon started, or null when it hasn't answered yet. */
  private lastRoots: StudioRoots | null = null;

  constructor(readonly socketPath: string) {}

  /** One request to Studio Files. Never throws and never hangs past `timeoutMs`. */
  request(method: "GET" | "POST", apiPath: string, opts: { body?: unknown; headers?: Record<string, string>; timeoutMs: number }): Promise<StudioFilesResult> {
    return new Promise((resolve) => {
      const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body), "utf8");
      // Nothing is written to a socket before it connects, so a failure before `connect` proves the request never reached
      // Studio; after it, a save may have landed.
      let connected = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: StudioFilesResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const failed = (detail: string) => settle({ ok: false, outcome: connected ? "indeterminate" : "not_sent", detail });
      // A fresh connection per request (no agent), so `connect` is this request's own.
      const req = http.request({
        socketPath: this.socketPath, method, path: apiPath, agent: false,
        headers: {
          Host: "127.0.0.1",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.byteLength) } : {}),
          ...(opts.headers ?? {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => settle({ ok: true, status: res.statusCode ?? 502,
          contentType: String(res.headers["content-type"] ?? "application/json"), body: Buffer.concat(chunks) }));
        res.on("close", () => { if (!res.complete) failed(`Studio Files' answer (HTTP ${res.statusCode}) broke off before it ended`); });
        res.on("error", (err) => failed(`Studio Files' answer (HTTP ${res.statusCode}) couldn't be read: ${err.message}`));
      });
      req.on("socket", (socket) => {
        if (!socket.connecting) connected = true;
        else socket.once("connect", () => { connected = true; });
      });
      req.on("error", (err) => failed(`Studio Files at ${this.socketPath}: ${err.message}`));
      timer = setTimeout(() => {
        failed(`Studio Files at ${this.socketPath} didn't answer within ${opts.timeoutMs}ms`);
        req.destroy();
      }, opts.timeoutMs);
      req.end(payload);
    });
  }

  /** Studio's roots answer, or why it couldn't be read. Only a good answer counts (`ok: true`, a list of absolute
   *  folders): anything else is a failure, and the last good answer stands. A good answer is Studio's word, an empty
   *  list included (Studio serves no folders now). */
  async roots(timeoutMs = STUDIO_FILES_ROOTS_TIMEOUT_MS): Promise<({ ok: true } & StudioRoots) | { ok: false; detail: string }> {
    const answer = await this.request("GET", "/api/files/roots", { timeoutMs });
    if (!answer.ok) return { ok: false, detail: answer.detail };
    if (answer.status !== 200) return { ok: false, detail: `Studio Files answered its roots with HTTP ${answer.status}` };
    let value: unknown;
    try { value = JSON.parse(answer.body.toString("utf8")); } catch { return { ok: false, detail: "Studio Files' roots answer isn't JSON" }; }
    const folders = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && path.isAbsolute(s));
    const { ok, roots, versioned } = (value ?? {}) as { ok?: unknown; roots?: unknown; versioned?: unknown };
    if (ok !== true) return { ok: false, detail: "Studio Files said it couldn't list its roots" };
    if (!folders(roots)) return { ok: false, detail: "Studio Files' roots answer isn't a list of absolute folders" };
    this.lastRoots = { roots, versioned: folders(versioned) ? versioned : null };
    return { ok: true, ...this.lastRoots };
  }

  /** Studio's roots now; while it isn't answering, its last good answer with why that one is old (`stale`). A failure
   *  only when Studio hasn't answered since this daemon started. */
  async knownRoots(): Promise<({ ok: true; stale: string | null } & StudioRoots) | { ok: false; detail: string }> {
    const live = await this.roots();
    if (live.ok) return { ...live, stale: null };
    return this.lastRoots ? { ok: true, ...this.lastRoots, stale: live.detail } : live;
  }
}

function canonical(folder: string): string | null {
  if (!path.isAbsolute(folder)) return null;
  try { return fs.realpathSync(folder); } catch { return path.resolve(folder); }
}

/** The Studio folder a file is in (compared by real path; the innermost when Studio's folders nest), and the file's path
 *  inside it as Studio spells that folder. null when the file is in none of Studio's folders. `file` is a real path. */
export function studioFileOf(file: string, studio: StudioRoots): { studioRoot: string; absolutePath: string } | null {
  let best: { studioRoot: string; real: string } | null = null;
  for (const folder of studio.roots) {
    const real = canonical(folder);
    if (real === null || (file !== real && !file.startsWith(real.endsWith(path.sep) ? real : `${real}${path.sep}`))) continue;
    if (!best || real.length > best.real.length) best = { studioRoot: folder, real };
  }
  return best ? { studioRoot: best.studioRoot, absolutePath: path.join(best.studioRoot, path.relative(best.real, file)) } : null;
}

/** Whether Studio serves this allowlisted root itself (the same folder, compared by its real path), and whether it keeps
 *  it in history. null when it doesn't: the root's own saves then use Core's contract, even for a file inside a Studio
 *  folder reached through it (studioFileOf decides where that file is saved). */
export function studioServedRoot(root: AllowlistRoot, studio: StudioRoots): StudioServedRoot | null {
  const studioRoot = studio.roots.find((folder) => canonical(folder) === root.canonicalPath);
  if (studioRoot === undefined) return null;
  const versioned = studio.versioned === null ? null : studio.versioned.some((folder) => canonical(folder) === root.canonicalPath);
  return { studioRoot, versioned };
}

/** The person a Studio names for a save (`x-openrig-by`: one key, `person` or `email`), or null. A claim: Core can't
 *  verify it, and records it as claimed. */
export function personFromBy(raw: string | undefined): string | null {
  if (!raw || Buffer.byteLength(raw, "utf8") > 512) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length !== 1) return null;
    const [key, id] = entries[0]!;
    return (key === "person" || key === "email") && typeof id === "string" && id.trim() !== "" ? id.trim() : null;
  } catch {
    return null;
  }
}
