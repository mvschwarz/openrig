// The part of the `ws` client the reverse channel's machine side uses (its relayed terminal sockets need pause/resume, which the
// global WebSocket doesn't have). `ws` is the library under @hono/node-ws, at the version already locked; it ships no types.
declare module "ws" {
  import type { EventEmitter } from "node:events";
  export default class WebSocket extends EventEmitter {
    constructor(url: string, options?: { headers?: Record<string, string> });
    static readonly OPEN: number;
    readonly readyState: number;
    send(data: string | Buffer): void;
    close(code?: number, reason?: string): void;
    pause(): void;
    resume(): void;
  }
}
