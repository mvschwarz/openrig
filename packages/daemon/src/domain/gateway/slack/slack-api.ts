// Slice-11 slack-connector — Slack HTTP client.
//
// `fetch`-based (http/https agnostic + injectable) matching the daemon's
// WebhookNotificationAdapter + its fake-fetch test pattern; every call is
// bounded by an explicit timeout with a structured failure result (never
// throws past the boundary, never hangs) — the remote-daemon-http discipline.
//
// Item 5 (the setup-scope trap): Slack's "Add New Webhook" grants ONLY the
// webhook scope; configured bot scopes are NOT granted until a full reinstall,
// with no warning. The ONLY proof of granted scopes is the `x-oauth-scopes`
// RESPONSE HEADER on a real API call — configured != granted. getGrantedScopes()
// reads exactly that header. Channel membership is likewise verified live
// (conversations.info.is_member) before declaring inbound ready.

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchImpl = (url, init) => fetch(url, init);
const DEFAULT_TIMEOUT_MS = 15000;

export interface HttpResult {
  ok: boolean; // transport+status ok (2xx)
  status: number;
  error?: string;
}

async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await run(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Post to a Slack incoming webhook. Fail-VISIBLE (item 3): any non-2xx or
 * transport error returns ok:false with a bounded error string — the caller
 * logs loudly and does NOT mark the alert seen (so it retries, never a silent drop).
 *
 * S10: RETIRED from the production path — outbound posts via postChatMessage on the in-daemon
 * subsystem (a webhook cannot carry thread_ts). Kept as a tested generic client; no production
 * caller remains.
 */
export async function postWebhook(
  url: string,
  payload: unknown,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<HttpResult> {
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { ok: false, status: res.status, error: `slack ${res.status}: ${text.slice(0, 160)}` };
      }
      return { ok: true, status: res.status };
    });
  } catch (e) {
    return { ok: false, status: 0, error: `webhook transport: ${(e as Error).message}` };
  }
}

export interface WebApiResult {
  retryAfterSeconds?: number;
  ok: boolean; // Slack-level ok (json.ok === true AND 2xx)
  status: number;
  grantedScopes: string[]; // parsed from x-oauth-scopes response header (item 5)
  json: Record<string, unknown>;
  error?: string;
  /** A 2xx whose body couldn't be read: the outcome is unknown, not failed (the post may have landed). */
  responseUnreadable?: true;
}

/** S10 shape-fix — the per-method REQUEST SHAPE. Slack's read methods (conversations.info /
 *  history / replies) reject a JSON POST with `invalid_arguments` (operator-measured live);
 *  their supported shape is GET with URL-query args. The external-upload methods
 *  (files.getUploadURLExternal / files.completeUploadExternal) are sent "form-post": url-encoded
 *  fields, objects/arrays as JSON strings, which is how Slack's own Web API client sends every call.
 *  files.getUploadURLExternal answers a JSON body with `invalid_arguments` ("missing required
 *  field: length / filename") although its reference lists JSON. Write methods (auth.test,
 *  apps.connections.open, chat.postMessage) keep JSON POST byte-identically — the default, so no
 *  existing caller changes shape implicitly. */
export type WebApiRequestShape = "json-post" | "get-query" | "form-post";

/** Call a Slack Web API method (Bearer token) and surface the granted-scope header. */
export async function callWebApi(
  method: string,
  token: string,
  body: Record<string, unknown>,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  shape: WebApiRequestShape = "json-post",
): Promise<WebApiResult> {
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      let res: Response;
      if (shape === "get-query") {
        // The read shape: args in the query string, Authorization only — no body, no
        // content-type (a body or JSON content-type is exactly what the endpoint rejects).
        const url = new URL(`https://slack.com/api/${method}`);
        for (const [k, v] of Object.entries(body)) {
          if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
        }
        res = await fetchImpl(url.toString(), {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
          signal,
        });
      } else if (shape === "form-post") {
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (v !== undefined && v !== null) form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
        }
        res = await fetchImpl(`https://slack.com/api/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
          body: form.toString(),
          signal,
        });
      } else {
        res = await fetchImpl(`https://slack.com/api/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(body),
          signal,
        });
      }
      const scopeHeader = res.headers.get("x-oauth-scopes") ?? "";
      const grantedScopes = scopeHeader
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      let json: Record<string, unknown> = {};
      let unreadable: string | undefined;
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch (e) {
        // A 2xx whose body we couldn't read (a timeout that fired after the headers, say) leaves the outcome
        // unknown, not failed: keep why, and say so, rather than reporting a bare status.
        if (res.ok) unreadable = withoutToken((e as Error)?.message ?? String(e), token);
      }
      const ok = res.ok && json.ok === true;
      const retryAfter = Number(res.headers.get("retry-after"));
      const error = ok ? undefined
        : unreadable !== undefined ? `response unreadable after HTTP ${res.status}: ${unreadable}`
        : String(json.error ?? `http ${res.status}`);
      return { ok, status: res.status, grantedScopes, json,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
        ...(unreadable !== undefined ? { responseUnreadable: true as const } : {}), error };
    });
  } catch (e) {
    return { ok: false, status: 0, grantedScopes: [], json: {}, error: `web-api transport: ${withoutToken((e as Error).message, token)}` };
  }
}

/** A transport error's message can quote the request's Authorization header (Node's fetch does for an invalid value),
 *  so the token, and each line of it, is removed before the message goes anywhere, as sent and as trimmed (Node trims
 *  the value before quoting it). A line shorter than 6 characters is left: removing it everywhere would garble the rest
 *  of the message. One pass, so a marker is never rescanned. */
function withoutToken(message: string, token: string): string {
  const lines = token.split(/[\r\n]+/).flatMap((line) => [line, line.trim()]).filter((part) => part.length >= 6);
  const parts = [...new Set([token, token.trim(), ...lines])].filter((part) => part.length > 0)
    .sort((a, b) => b.length - a.length);
  if (parts.length === 0) return message;
  const pattern = new RegExp(parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return message.replace(pattern, "[redacted]");
}

/** Item 5: read the ACTUAL granted scopes from the response header (configured != granted). */
export async function getGrantedScopes(
  token: string,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; granted: string[]; error?: string }> {
  const r = await callWebApi("auth.test", token, {}, fetchImpl, timeoutMs);
  return { ok: r.ok, granted: r.grantedScopes, error: r.error };
}

/** Named-bot delivery: the app a bot's posts belong to (`bots.info`, needs `users:read`). A transport,
 *  rate-limit or server failure is retryable; Slack's own refusal (`missing_scope`, `bot_not_found`) is not. */
export async function lookupBotApp(
  token: string,
  botId: string,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: true; appId: string } | { ok: false; retryable: boolean; error: string }> {
  const r = await callWebApi("bots.info", token, { bot: botId }, fetchImpl, timeoutMs, "get-query");
  const appId = (r.json.bot as { app_id?: unknown } | undefined)?.app_id;
  if (r.ok && typeof appId === "string" && appId) return { ok: true, appId };
  return {
    ok: false,
    retryable: r.status === 0 || r.status === 429 || r.status >= 500,
    error: r.ok ? "bots.info named no app_id" : (r.error ?? "bots.info failed"),
  };
}

/** OPR.0.5.6.2 — authenticated private-file download (`url_private` + Bearer,
 *  the verified inbound mechanic from the human-layer design §4.1). The host
 *  gate (`isSlackHost`) is enforced HERE so the Bearer token can never reach
 *  a non-Slack URL, whatever caller reaches this function. Bounded:
 *  a body over `maxBytes` is refused, never truncated-and-stored. Slack's
 *  classic auth-failure mode returns an HTML login page with status 200 —
 *  detected by content-type and named, so garbage is never stored as the file.
 *  Errors are MESSAGES, not exceptions: the caller's failure-honesty contract
 *  needs a name per file, never a thrown loss of the whole event. */
export const INBOUND_FILE_MAX_BYTES = 26_214_400; // 25 MiB — bounded write per product limits

/** R1 F1 — the anchored Slack-host verdict: https + URL-parsed hostname that is
 *  exactly `slack.com` or ends with `.slack.com`. Never a substring match. */
export function isSlackHost(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"));
  } catch {
    return false;
  }
}

export async function downloadPrivateFile(
  url: string,
  token: string,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 30_000,
  maxBytes = INBOUND_FILE_MAX_BYTES,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  // The token boundary: refuse before ANY network I/O so a future caller
  // cannot send this Bearer token off slack.com by forgetting its own check.
  if (!isSlackHost(url)) {
    return { ok: false as const, error: "refused: non-Slack url host" };
  }
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal } as RequestInit);
      if (!res.ok) return { ok: false as const, error: `http ${res.status}` };
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        return { ok: false as const, error: "auth failure (Slack served an HTML page instead of the file)" };
      }
      // Enforce the bound while receiving, including chunked responses without
      // Content-Length. arrayBuffer() would allocate the entire oversized file
      // before checking the limit.
      if (!res.body) return { ok: true as const, bytes: new Uint8Array() };
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false as const, error: `exceeds size bound (${length} > ${maxBytes})` };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true as const, bytes };
    });
  } catch (e) {
    return { ok: false, error: withoutToken((e as Error).message, token) || "download failed" };
  }
}

export interface ScopeVerdict {
  ok: boolean;
  granted: string[];
  missing: string[];
  error?: string;
}

/** Item 5: verify the token actually HAS the required scopes (from the header, not config). */
export async function verifyScopes(
  token: string,
  required: string[],
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScopeVerdict> {
  const g = await getGrantedScopes(token, fetchImpl, timeoutMs);
  if (!g.ok) return { ok: false, granted: g.granted, missing: required, error: g.error };
  const grantedSet = new Set(g.granted);
  const missing = required.filter((s) => !grantedSet.has(s));
  return { ok: missing.length === 0, granted: g.granted, missing };
}

/** Item 5: verify the bot is actually a MEMBER of the channel before inbound-ready. */
export async function verifyChannelMembership(
  token: string,
  channel: string,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; isMember: boolean; isPrivate: boolean | null; name?: string; error?: string }> {
  const r = await callWebApi("conversations.info", token, { channel }, fetchImpl, timeoutMs, "get-query");
  if (!r.ok) return { ok: false, isMember: false, isPrivate: null, error: r.error };
  const ch = (r.json.channel ?? {}) as { is_member?: boolean; is_private?: unknown; name?: string };
  return {
    ok: true,
    isMember: ch.is_member === true,
    isPrivate: typeof ch.is_private === "boolean" ? ch.is_private : null,
    name: ch.name,
  };
}

/** A person's one-to-one DM with the app (`conversations.open` with one user, needs `im:write`): the DM's channel id, which
 *  every post, reconcile scan and thread in it uses. Opening an open DM returns the same id and posts nothing. A failure is
 *  Slack's own error, or the transport's, never a guessed channel. */
export async function openDirectMessage(
  token: string,
  userId: string,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: true; channel: string } | { ok: false; error: string }> {
  const r = await callWebApi("conversations.open", token, { users: userId }, fetchImpl, timeoutMs);
  const id = (r.json.channel as { id?: unknown } | undefined)?.id;
  if (r.ok && typeof id === "string" && id.trim()) return { ok: true, channel: id.trim() };
  return { ok: false, error: r.ok ? "conversations.open named no channel" : (r.error ?? "conversations.open failed") };
}

/** One page of a directory read: only the projected fields, never Slack's whole object; on failure, Slack's own result. */
export type DirectoryPage<T> = { ok: true; items: T[]; nextCursor: string | null } | { ok: false; result: WebApiResult };
export interface DirectoryChannel { id: string; name: string; isMember: boolean }
export interface DirectoryUser { id: string; name: string; realName: string | null; displayName: string | null; isBot: boolean; deleted: boolean }

function directoryPage<T>(r: WebApiResult, key: string, project: (raw: Record<string, unknown>) => T): DirectoryPage<T> {
  if (!r.ok) return { ok: false, result: r };
  const raw = Array.isArray(r.json[key]) ? (r.json[key] as Record<string, unknown>[]) : [];
  const next = (r.json.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
  return { ok: true, items: raw.map(project), nextCursor: typeof next === "string" && next ? next : null };
}

/** One page of the workspace's public, unarchived channels (conversations.list; channels:read). */
export async function listPublicChannels(
  token: string,
  page: { cursor?: string; limit: number },
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<DirectoryPage<DirectoryChannel>> {
  const r = await callWebApi("conversations.list", token,
    { types: "public_channel", exclude_archived: true, limit: page.limit, cursor: page.cursor }, fetchImpl, timeoutMs, "get-query");
  return directoryPage(r, "channels", (c) => ({ id: String(c.id), name: String(c.name ?? ""), isMember: c.is_member === true }));
}

/** One page of the workspace's people (users.list; users:read), without email or other profile fields. */
export async function listUsers(
  token: string,
  page: { cursor?: string; limit: number },
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<DirectoryPage<DirectoryUser>> {
  const r = await callWebApi("users.list", token, { limit: page.limit, cursor: page.cursor }, fetchImpl, timeoutMs, "get-query");
  return directoryPage(r, "members", (u) => {
    const profile = (u.profile ?? {}) as { display_name?: unknown };
    return {
      id: String(u.id), name: String(u.name ?? ""),
      realName: typeof u.real_name === "string" ? u.real_name : null,
      displayName: typeof profile.display_name === "string" && profile.display_name ? profile.display_name : null,
      isBot: u.is_bot === true, deleted: u.deleted === true,
    };
  });
}

/** Inbound Socket Mode: open a WebSocket URL via apps.connections.open (app-level xapp token). */
export async function openSocketConnection(
  appToken: string,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; url?: string; error?: string }> {
  const r = await callWebApi("apps.connections.open", appToken, {}, fetchImpl, timeoutMs);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, url: r.json.url as string };
}

// ── S10 outbound images — the EXTERNAL-UPLOAD flow (the only living upload path) ────────────
// `files.upload` was sunset 2025-11-12 and no longer functions (affordance-verified). The flow:
//   1. files.getUploadURLExternal (filename, length)  → { upload_url, file_id }
//   2. POST the raw bytes to upload_url (octet-stream)
//   3. files.completeUploadExternal ({ files, channel_id, thread_ts?, initial_comment? })
// Scope: files:write. thread_ts attaches the file INTO the conversation thread.

export async function getUploadURLExternal(
  token: string,
  filename: string,
  length: number,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; uploadUrl?: string; fileId?: string; error?: string }> {
  const r = await callWebApi("files.getUploadURLExternal", token, { filename, length }, fetchImpl, timeoutMs, "form-post");
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, uploadUrl: r.json.upload_url as string, fileId: r.json.file_id as string };
}

/** Leg 2: POST the raw bytes to the pre-signed upload URL (octet-stream, no auth header). The
 *  default timeout grows with the size (a screen recording can be tens of MB): 15 s plus 1 s per 512 KiB. */
export async function uploadBytesExternal(
  uploadUrl: string,
  bytes: Uint8Array,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS + Math.ceil(bytes.length / 524_288) * 1000,
): Promise<HttpResult> {
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      const res = await fetchImpl(uploadUrl, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes as unknown as RequestInit["body"],
        signal,
      });
      if (!res.ok) return { ok: false, status: res.status, error: `upload ${res.status}` };
      return { ok: true, status: res.status };
    });
  } catch (e) {
    return { ok: false, status: 0, error: `upload transport: ${(e as Error).message}` };
  }
}

export async function completeUploadExternal(
  token: string,
  input: { files: { id: string; title?: string }[]; channelId: string; threadTs?: string; initialComment?: string },
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  const body: Record<string, unknown> = { files: input.files, channel_id: input.channelId };
  if (input.threadTs) body.thread_ts = input.threadTs;
  if (input.initialComment) body.initial_comment = input.initialComment;
  const r = await callWebApi("files.completeUploadExternal", token, body, fetchImpl, timeoutMs, "form-post");
  return { ok: r.ok, error: r.error };
}

/** Search either history order (root newest-first; replies earliest-first) via
 * supported cursors under one total timeout and a finite page bound. A found
 * marker stops the scan; incomplete records partial evidence for the caller.
 * No timestamp cutoff is inferred from in-memory or durable attempt records. */
export async function fetchRecentMessageTexts(
  token: string,
  channel: string,
  threadTs: string | undefined,
  fetchImpl: FetchImpl = defaultFetch,
  limit = 100,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  reconcileMarker?: string,
): Promise<{ ok: boolean; texts: string[]; messages: { text: string; ts: string }[]; error?: string; incomplete?: string }> {
  const method = threadTs ? "conversations.replies" : "conversations.history";
  const messages: { text: string; ts: string }[] = [];
  const result = (ok: boolean, error?: string) => ({ ok, texts: messages.map((m) => m.text), messages, error });
  const deadline = performance.now() + timeoutMs;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let usablePages = 0;
  // Partial history is evidence about the scan, never proof of absence. Preserve
  // the initial-request failure outcome; after a usable page let delivery warn
  // and retain main's at-least-once retry policy for human notifications.
  const incomplete = (reason: string) => usablePages === 0
    ? result(false, reason)
    : { ...result(true), incomplete: reason.slice(0, 160) };
  for (let page = 0; page < 10; page++) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return incomplete("reconcile pagination exceeded its total timeout");
    const body: Record<string, unknown> = { channel, limit, ...(threadTs ? { ts: threadTs } : {}), ...(cursor ? { cursor } : {}) };
    const response = await callWebApi(method, token, body, fetchImpl, remainingMs, "get-query");
    if (!response.ok) return incomplete(response.error ?? "reconcile request failed");
    usablePages++;
    const pageMessages = (response.json.messages ?? []) as { text?: string; ts?: string }[];
    messages.push(...pageMessages.map((message) => ({ text: String(message.text ?? ""), ts: String(message.ts ?? "") })));
    if (reconcileMarker && messages.some((message) => message.text.includes(reconcileMarker))) return result(true);
    const metadata = response.json.response_metadata as { next_cursor?: unknown } | undefined;
    const nextCursor = typeof metadata?.next_cursor === "string" ? metadata.next_cursor.trim() : "";
    if (!nextCursor && response.json.has_more !== true) return result(true);
    if (!nextCursor) return incomplete("reconcile pagination has more messages but no next cursor");
    if (cursors.has(nextCursor)) return incomplete("reconcile pagination repeated a cursor");
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return incomplete("reconcile pagination exceeded its 10-page bound");
}

export interface PostChatMessageInput {
  channel: string;
  text: string; // notification fallback — always set (affordance-verified: keep a text arg on all posts)
  blocks?: unknown[];
  /** Thread reply: the PARENT message's ts (never a reply's ts — the affordance discriminator). */
  thread_ts?: string;
  unfurl_links?: boolean;
  unfurl_media?: boolean;
}

export type PostChatMessageResult =
  /** `threadTs`: where Slack placed the message, from the posted message in its answer: the thread's parent, or null for a
   *  top-level message. Absent when the answer doesn't include the posted message. */
  | { ok: true; status: number; ts: string; threadTs?: string | null }
  | { ok: false; status: number; error?: string; responseUnreadable?: true };

/** The longest Retry-After `postChatMessage` waits for inline. A 429 means Slack
 *  rejected the post WITHOUT accepting it, so one bounded wait and one retry can
 *  never double-post (and delivery reconciles by marker on any later replay). A
 *  longer requested pause, a missing header, or any non-429 failure keeps the
 *  immediate-failure behavior: the existing retain-and-replay machinery owns
 *  long rate-limit windows, not this call. */
const MAX_POST_RATE_LIMIT_WAIT_MS = 10_000;

/** S10 — outbound posting via the Web API (`chat.postMessage`). The R2 native shape needs
 *  thread_ts, which an incoming webhook cannot carry — the webhook path retires with the relay.
 *  A1.2 identity rail: this function NEVER accepts per-message `username`/`icon_*` overrides —
 *  the app's own identity is the only outbound identity (the customize-absence proof leg).
 *  Returns the posted message's ts (the thread anchor for a NEW conversation root). */
export async function postChatMessage(
  token: string,
  input: PostChatMessageInput,
  fetchImpl: FetchImpl = defaultFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<PostChatMessageResult> {
  const body: Record<string, unknown> = { channel: input.channel, text: input.text };
  if (input.blocks?.length) body.blocks = input.blocks;
  if (input.thread_ts) body.thread_ts = input.thread_ts;
  if (input.unfurl_links !== undefined) body.unfurl_links = input.unfurl_links;
  if (input.unfurl_media !== undefined) body.unfurl_media = input.unfurl_media;
  let r = await callWebApi("chat.postMessage", token, body, fetchImpl, timeoutMs);
  if (!r.ok && r.status === 429) {
    const waitMs = (r.retryAfterSeconds ?? 0) * 1000;
    if (waitMs > 0 && waitMs <= MAX_POST_RATE_LIMIT_WAIT_MS) {
      await sleep(waitMs);
      r = await callWebApi("chat.postMessage", token, body, fetchImpl, timeoutMs);
    }
  }
  if (!r.ok) return { ok: false, status: r.status, error: r.error, ...(r.responseUnreadable ? { responseUnreadable: true as const } : {}) };
  const ts = typeof r.json.ts === "string" ? r.json.ts.trim() : "";
  if (!ts) {
    return { ok: false, status: r.status, error: "chat.postMessage returned ok without a message ts" };
  }
  // #2234: Slack can accept a reply to a deleted thread root as a new top-level message, with no thread_ts.
  const message = (r.json as { message?: unknown }).message;
  if (!message || typeof message !== "object") return { ok: true, status: r.status, ts };
  const parent = (message as { thread_ts?: unknown }).thread_ts;
  const threadTs = typeof parent === "string" && parent.trim() && parent.trim() !== ts ? parent.trim() : null;
  return { ok: true, status: r.status, ts, threadTs };
}
