import { createHash } from "node:crypto";
import { connectMcpHub, HubError, type HubConnect, type HubSession } from "./hub-client.js";

// One hub session per binding, kept across its looks and passes. Every new session costs the hub an initialize, its initialized
// notice, the transport's stream request and a tools/list before the first real call, so a session per look (every ~10 s per seat)
// was most of what a connector sent. A session is made again only when it can't serve: the key was refused (401), the hub no longer
// knows the session (404), the transport failed, or the binding's hub, key or credential revision changed. Never shared between
// bindings: each speaks with its own key.

/** Whether an error means this binding's session can't be used again: a refused key, a session the hub has forgotten, or a transport
 *  that failed (an unreachable hub, a call cut off by its deadline). A refusal of one call (a bad argument) keeps the session. */
export function sessionSpent(error: unknown): boolean {
  if (!(error instanceof HubError)) return true;
  return error.kind === "revoked" || error.kind === "unavailable" || error.answered?.status === 404;
}

interface Entry { key: string; session: Promise<HubSession> }

export class HubSessionPool {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly connect: HubConnect = connectMcpHub) {}

  /** This binding's session for one look or pass, its calls bounded by `signal` (and a new session's first contact too). `kept`: the
   *  session stays open for the next look, so the caller doesn't end it. A hub client that keeps no session (a test's fake) is handed
   *  over as it is, not kept, and its caller ends it as before. A connect that fails leaves nothing kept: the next look tries again. */
  async acquire(bindingId: string, hubUrl: string, token: string, revision: number, signal?: AbortSignal): Promise<{ hub: HubSession; kept: boolean }> {
    const key = `${hubUrl}\n${revision}\n${createHash("sha256").update(token).digest("hex")}`;
    let entry = this.entries.get(bindingId);
    if (entry && entry.key !== key) { this.drop(bindingId); entry = undefined; }
    if (!entry) {
      const made: Entry = { key, session: this.connect(hubUrl, token, signal, { keep: true }) };
      this.entries.set(bindingId, made);
      made.session.catch(() => { if (this.entries.get(bindingId) === made) this.entries.delete(bindingId); });
      entry = made;
    }
    const session = await entry.session;
    if (session.scoped) return { hub: session.scoped(signal), kept: true };
    if (this.entries.get(bindingId) === entry) this.entries.delete(bindingId);
    return { hub: session, kept: false };
  }

  /** Forget a binding's session and close it: after an error that spends it, or when the binding is gone. */
  drop(bindingId: string): void {
    const entry = this.entries.get(bindingId);
    if (!entry) return;
    this.entries.delete(bindingId);
    entry.session.then((session) => session.end()).catch(() => {});
  }

  /** Close every session but those of these bindings (the active ones). */
  keepOnly(bindingIds: Iterable<string>): void {
    const keep = new Set(bindingIds);
    for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.drop(id);
  }

  /** Close every session (the connector's stop). */
  endAll(): void { for (const id of [...this.entries.keys()]) this.drop(id); }

  /** How many bindings have a session kept (status and tests). */
  get size(): number { return this.entries.size; }
}
