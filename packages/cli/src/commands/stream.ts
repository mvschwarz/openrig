import { Command } from "commander";
import { DaemonClient, DaemonResponseError, DaemonTimeoutError, openRigUrlEntranceProblem, readOpenRigUrlRefusalBody, openRigUrlHeaders } from "../client.js";
import { redirectWithHeaders } from "@openrig/daemon/host-headers";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { shellQuote } from "../cross-host-executor.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { streamOutcome } from "./stream-outcome.js";
import { reportProseInputError, resolveProseInput } from "../prose-input.js";

/**
 * `rig stream` — coordination primitive L1 commands (PL-004 Phase A).
 *
 * Backed by `/api/stream`. Operates only via the daemon HTTP API.
 * Does NOT touch the POC `rigx-stream-proto` filesystem state.
 */

export interface StreamDeps extends StatusDeps {
  fetchImpl?: typeof fetch;
}

interface WatchedStreamItem {
  tsEmitted: string;
  sourceSession: string;
  body: string;
  [key: string]: unknown;
}

async function withClient<T>(
  deps: StreamDeps,
  json: boolean | undefined,
  fn: (client: DaemonClient) => Promise<T>
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status, { json })) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

function printResult(json: boolean, body: unknown, status: number): void {
  if (json) {
    console.log(JSON.stringify(body));
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

/**
 * Added to an emit whose reply came too late or unreadable: the item may still have landed, and the
 * daemon keeps one item per stream item ID, so only a retry with the same ID can't add a second one.
 */
function emitRetryGuidance(id: string | undefined, source: string, sentAt: number): string {
  if (id !== undefined) {
    return `The item may still land. To retry safely, repeat the same emit with --id ${shellQuote(id)}; the daemon keeps one item per ID. To check first: rig stream show ${shellQuote(id)}.`;
  }
  // The daemon records the seat the request came from (its seat env), not --source, when the two differ.
  const recorded = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim() || source;
  // Five minutes before the send, for a daemon whose clock runs behind this one.
  const since = new Date(sentAt - 5 * 60_000).toISOString();
  return `The item may still land, and this emit had no --id, so emitting again can add a second item. Check first: rig stream list --source ${shellQuote(recorded)} --since ${since}. Pass a stable --id on emits so a later retry is safe.`;
}

function isWatchedStreamItem(value: unknown): value is WatchedStreamItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.tsEmitted === "string"
    && typeof item.sourceSession === "string"
    && typeof item.body === "string";
}

function printWatchData(data: string, json: boolean): void {
  try {
    const item = JSON.parse(data) as unknown;
    if (!isWatchedStreamItem(item)) return;
    if (json) console.log(JSON.stringify(item));
    else console.log(`[${item.tsEmitted} ${item.sourceSession}] ${item.body}`);
  } catch {
    // The daemon emits one JSON item per data line. Ignore malformed frames.
  }
}

async function consumeWatch(body: ReadableStream<Uint8Array>, json: boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const consumeLines = (flush: boolean): void => {
    const lines = buffer.split(/\r\n|[\r\n]/);
    buffer = flush ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line.startsWith("data:")) printWatchData(line.slice(5).trim(), json);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      consumeLines(false);
    }
    buffer += decoder.decode();
    if (buffer) {
      buffer += "\n";
      consumeLines(true);
    }
  } finally {
    reader.releaseLock();
  }
}

export function streamCommand(depsOverride?: StreamDeps): Command {
  const cmd = new Command("stream").description("Coordination L1 — append-only intake stream");
  const getDeps = (): StreamDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .command("emit")
    .description("Append a stream item")
    .requiredOption("--source <session>", "Source session (e.g. dev-build@starter)")
    .option("--body <text>", "Stream item body (this or --body-file is required)")
    .option("--body-file <path>", "Read the stream item body from a file path (use - for stdin; mutually exclusive with --body). The file's text is never parsed by a shell")
    .option("--hint-destination <session>", "Hint at intended destination seat (the queue worker routes by this hint)")
    .option("--hint-type <type>", "Hint type (e.g. review, handoff, idea)")
    .option("--hint-urgency <urgency>", "Hint urgency (routine, urgent, critical)")
    .option("--hint-tags <tags>", "Comma-separated hint tags")
    .option("--format <fmt>", "Observation body format")
    .option("--interrupt", "Mark item as interrupting")
    .option("--id <streamItemId>", "Idempotent stream_item_id (skip if not provided)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Stream intake is on by default: the seat named by stream.intake (queue.worker unless set)
gets an intake row for each item, which wakes it, or a note on its intake row still pending.
--hint-urgency critical or --interrupt makes that row urgent. The reply names only the stream item.
To keep emits passive: rig config set stream.intake off`)
    .action(async (opts: {
      source: string;
      body?: string;
      bodyFile?: string;
      hintDestination?: string;
      hintType?: string;
      hintUrgency?: string;
      hintTags?: string;
      format?: string;
      interrupt?: boolean;
      id?: string;
      json?: boolean;
    }) => {
      let body: string | undefined;
      try {
        body = await resolveProseInput({ inline: opts.body, file: opts.bodyFile }, { inline: "--body", file: "--body-file", noun: "body" });
      } catch (err) {
        reportProseInputError(err, Boolean(opts.json));
        return;
      }
      if (body === undefined) {
        reportProseInputError(Object.assign(new Error("--body or --body-file is required."), {
          code: "body_required",
          fact: "Neither --body nor --body-file was passed, so there is nothing to emit.",
          consequence: "The command did not run; the daemon was not contacted.",
          action: "Pass the body with --body <text> or --body-file <path|->." }), Boolean(opts.json));
        return;
      }
      const deps = getDeps();
      const tags = opts.hintTags ? opts.hintTags.split(",").map((s) => s.trim()).filter(Boolean) : null;
      await withClient(deps, opts.json, async (client) => {
        const sentAt = Date.now();
        const res = await client.post<Record<string, unknown>>("/api/stream/emit", {
          streamItemId: opts.id,
          sourceSession: opts.source,
          body,
          ...(opts.format ? { format: opts.format } : {}),
          hintDestination: opts.hintDestination ?? null,
          hintType: opts.hintType ?? null,
          hintUrgency: opts.hintUrgency ?? null,
          hintTags: tags,
          interrupt: opts.interrupt ?? false,
        }).catch((error: unknown): never => {
          // The shared renderer reads both as an UNKNOWN outcome; name the retry that can't duplicate.
          if (error instanceof DaemonTimeoutError || error instanceof DaemonResponseError) {
            error.message += ` ${emitRetryGuidance(opts.id, opts.source, sentAt)}`;
          }
          throw error;
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("list")
    .description("List stream items chronologically")
    .option("--source <session>", "Filter by source session")
    .option("--hint-destination <session>", "Filter by hint destination")
    .option("--tag <tag>", "Filter by exact hint tag")
    .option("--since <iso>", "Include items emitted at or after this ISO timestamp")
    .option("--until <iso>", "Include items emitted at or before this ISO timestamp")
    .option("--limit <n>", "Result limit", "100")
    .option("--after <sortKey>", "Cursor pagination — return items after this sort key")
    .option("--include-archived", "Include archived items")
    .option("--metadata-only", "List metadata without bodies or excerpts (requires a supporting daemon)")
    .option("--json", "JSON output for agents")
    .action(async (opts: {
      source?: string;
      hintDestination?: string;
      tag?: string;
      since?: string;
      until?: string;
      limit: string;
      after?: string;
      includeArchived?: boolean;
      metadataOnly?: boolean;
      json?: boolean;
    }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      if (opts.source) params.set("sourceSession", opts.source);
      if (opts.hintDestination) params.set("hintDestination", opts.hintDestination);
      if (opts.tag) params.set("hintTag", opts.tag);
      if (opts.since) params.set("since", opts.since);
      if (opts.until) params.set("until", opts.until);
      if (opts.limit) params.set("limit", opts.limit);
      if (opts.after) params.set("afterSortKey", opts.after);
      if (opts.includeArchived) params.set("includeArchived", "true");
      await withClient(deps, opts.json, async (client) => {
        // Do not send an unknown query flag to /list: older daemons ignore it and return bodies.
        const path = opts.metadataOnly ? "/api/stream/list/metadata" : "/api/stream/list";
        const unsupported = () => printResult(opts.json ?? false, {
          error: "stream_metadata_unsupported",
          message: "This daemon does not support metadata-only stream lists. Upgrade the daemon; no observation bodies were requested.",
        }, 400);
        try {
          const res = await client.get<unknown>(`${path}?${params.toString()}`);
          if (opts.metadataOnly && res.status === 404) return unsupported();
          printResult(opts.json ?? false, res.data, res.status);
        } catch (error) {
          // Some older daemons return a plain-text 404, which the JSON client rejects.
          if (opts.metadataOnly && error instanceof DaemonResponseError && error.status === 404) return unsupported();
          throw error;
        }
      });
    });

  cmd
    .command("watch")
    .description("Watch the stream (initial replay + live items)")
    .option("--json", "Emit one StreamItem JSON object per line")
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      // --json promises one StreamItem per line, so a failure to connect goes to stderr like watch's other errors.
      await withClient(deps, undefined, async (client) => {
        try {
          // OPENRIG_URL's entrance (a sign-in door) wants its headers here too; a redirect isn't followed, so they go nowhere else.
          const door = openRigUrlHeaders(client.baseUrl);
          const redirect = redirectWithHeaders(door, undefined);
          const res = await (deps.fetchImpl ?? fetch)(`${client.baseUrl}/api/stream/sse`, {
            headers: { ...door, Accept: "text/event-stream" }, ...(redirect ? { redirect } : {}),
          });
          if (!res.ok) {
            const redirected = openRigUrlEntranceProblem(door, res.status, { frontDoor: res.headers?.has("x-openrig-front-door") === true, body: await readOpenRigUrlRefusalBody(door, res) });
            void res.body?.cancel().catch(() => {});
            console.error(redirected ? `Watch failed: ${redirected}` : `Watch failed (HTTP ${res.status})`);
            process.exitCode = res.status >= 500 ? 2 : 1;
            return;
          }
          if (!res.body) {
            console.error("Watch failed: response body missing");
            process.exitCode = 2;
            return;
          }
          await consumeWatch(res.body, opts.json ?? false);
        } catch (err) {
          console.error(`Watch error: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 2;
        }
      });
    });

  cmd
    .command("show <streamItemId>")
    .description("Fetch one stream item by id, with what became of it (routing, linked work and its state)")
    .option("--json", "JSON output for agents")
    .action(async (streamItemId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, opts.json, async (client) => {
        const res = await client.get<unknown>(`/api/stream/${encodeURIComponent(streamItemId)}`);
        if (res.status >= 400 || !res.data || typeof res.data !== "object") { printResult(opts.json ?? false, res.data, res.status); return; }
        const outcome = await streamOutcome(client, streamItemId)
          .catch((error: unknown) => ({ stage: "unavailable", summary: error instanceof Error ? error.message : "routing records unavailable" }));
        printResult(opts.json ?? false, { ...(res.data as Record<string, unknown>), outcome }, res.status);
      });
    });

  cmd
    .command("archive <streamItemId>")
    .description("Soft-archive a stream item (audit row preserved)")
    .option("--json", "JSON output for agents")
    .action(async (streamItemId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, opts.json, async (client) => {
        const res = await client.post<unknown>(`/api/stream/${encodeURIComponent(streamItemId)}/archive`, {});
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  // Slice 22 outcome 9: hub readers. Naming the reader is enough; its filter defaults to items addressed to it or tagged
  // with its session, seat name or logical id.
  cmd
    .command("subscribe <readerSession>")
    .description("Subscribe a reader seat to stream items addressed to it or matching its topics (hint tags)")
    .option("--tags <tags>", "Comma-separated hint tags to match (any of); default: the reader's own ids")
    .option("--type <hintType>", "Match only this hint type")
    .option("--actor <session>", "Who sets this up, when not run from a managed seat")
    .option("--json", "JSON output for agents")
    .action(async (readerSession: string, opts: { tags?: string; type?: string; actor?: string; json?: boolean }) => {
      const hintTags = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : [];
      await withClient(getDeps(), opts.json, async (client) => {
        const res = await client.post<unknown>("/api/stream/subscriptions", { readerSession, hintTags, hintType: opts.type ?? null,
          ...(opts.actor ? { actor: opts.actor } : {}) });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("unsubscribe <readerSession>")
    .description("Remove a reader seat's stream subscription")
    .option("--json", "JSON output for agents")
    .action(async (readerSession: string, opts: { json?: boolean }) => {
      await withClient(getDeps(), opts.json, async (client) => {
        const res = await client.delete<unknown>(`/api/stream/subscriptions/${encodeURIComponent(readerSession)}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("subscriptions")
    .description("List stream subscriptions, each with its unread count and size")
    .option("--json", "JSON output for agents")
    .action(async (opts: { json?: boolean }) => {
      await withClient(getDeps(), opts.json, async (client) => {
        const res = await client.get<unknown>("/api/stream/subscriptions");
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("read")
    .description("Read the next page of your subscription (at most 20 items, 2,000-character excerpts) and advance your cursor")
    .option("--limit <n>", "Items in this page (at most 20)")
    .option("--reader <session>", "The reader, when not run from a managed seat")
    .option("--json", "JSON output for agents")
    .action(async (opts: { limit?: string; reader?: string; json?: boolean }) => {
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        console.error("--limit must be a positive integer");
        process.exitCode = 1;
        return;
      }
      await withClient(getDeps(), opts.json, async (client) => {
        const res = await client.post<unknown>("/api/stream/read", { ...(limit ? { limit } : {}), ...(opts.reader ? { reader: opts.reader } : {}) });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("act <streamItemId>")
    .description("Record what you did about a stream item: link the work you opened or joined, decline with a reason, or mark it a duplicate")
    .option("--work <qitemId>", "The queue row you opened or joined for it")
    .option("--decline <reason>", "Decline it, with your reason (yours only; others may still act)")
    .option("--duplicate <id>", "The queue row or stream item it repeats")
    .option("--reader <session>", "The reader, when not run from a managed seat")
    .option("--json", "JSON output for agents")
    .action(async (streamItemId: string, opts: { work?: string; decline?: string; duplicate?: string; reader?: string; json?: boolean }) => {
      const chosen = [opts.work && "work", opts.decline && "decline", opts.duplicate && "duplicate"].filter(Boolean);
      if (chosen.length !== 1) {
        console.error("Give exactly one of --work, --decline or --duplicate");
        process.exitCode = 1;
        return;
      }
      const body = opts.work ? { action: "act", workQitemId: opts.work } : opts.decline ? { action: "decline", reason: opts.decline }
        : { action: "duplicate", duplicateOf: opts.duplicate };
      await withClient(getDeps(), opts.json, async (client) => {
        const res = await client.post<unknown>(`/api/stream/${encodeURIComponent(streamItemId)}/act`, { ...body, ...(opts.reader ? { reader: opts.reader } : {}) });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  return cmd;
}
