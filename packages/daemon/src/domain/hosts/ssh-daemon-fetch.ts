// A GET against an ssh-registered machine's own loopback daemon, carried on ssh's stdio forward (`ssh -W`): the HTTP
// exchange is the child's stdin and stdout, so nothing listens on this machine and no remote shell runs. ssh's own
// configuration and keys decide who gets in. BatchMode: a daemon has nobody to answer a password or host-key prompt.
//
// Shaped as a `fetch` for remoteRawRequest, which keeps its deadline: the abort signal ends the ssh child.

import { spawn as nodeSpawn } from "node:child_process";
import { request } from "node:http";
import { Duplex, type Readable, type Writable } from "node:stream";

/** The port a daemon listens on unless its owner changed `daemon.port`; an ssh entry carries no other. */
export const SSH_REMOTE_DAEMON_URL = "http://127.0.0.1:7433";
const SSH_CONNECT_TIMEOUT_SECONDS = 5;
const STDERR_LIMIT = 500;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface SshChild {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "close", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type SshSpawn = (command: string, args: string[]) => SshChild;

export function sshDaemonFetch(host: { target: string; user?: string }, spawn: SshSpawn = nodeSpawn as unknown as SshSpawn): typeof fetch {
  return ((input: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const url = new URL(input);
    // `--` ends ssh's option parsing, so a target beginning with `-` is never read as an option.
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
      ...(host.user ? ["-l", host.user] : []), "-W", url.host, "--", host.target]);

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer | string) => { stderr = (stderr + String(chunk)).slice(-STDERR_LIMIT); });
    const closed = new Promise<void>((done) => {
      child.on("close", () => done());
      child.on("error", (error) => { stderr = error.message; done(); });
    });
    // ssh that exits before reading its input closes the pipe; the failure is reported from its stderr below.
    child.stdin.on("error", () => {});

    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      init?.signal?.removeEventListener("abort", abort);
      child.kill("SIGTERM");
      return true;
    };
    const abort = () => { if (settle()) reject(new Error("ssh read aborted")); };
    const fail = (error: Error) => {
      // The broken connection is seen before ssh's exit; wait for it so the answer names ssh's own reason.
      void closed.then(() => { if (settle()) reject(new Error(stderr.trim() ? `ssh: ${stderr.trim()}` : error.message)); });
    };
    if (init?.signal?.aborted) return abort();
    init?.signal?.addEventListener("abort", abort, { once: true });

    const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
    socket.on("error", fail);
    const req = request({
      method: "GET",
      path: `${url.pathname}${url.search}`,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), host: url.host, connection: "close" },
      createConnection: () => socket as never,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => {
        if (!settle()) return;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) if (typeof value === "string") headers.set(name, value);
        const status = res.statusCode ?? 502;
        // This runs after the executor returned, so a status `Response` refuses must reject here or it throws uncaught.
        try {
          resolve(new Response(NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks), { status, headers }));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", fail);
    req.end();
  })) as typeof fetch;
}
