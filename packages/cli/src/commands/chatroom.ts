import { Command } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError, openRigUrlHeaders, openRigUrlRedirectProblem, type DaemonResponse } from "../client.js";
import { redirectWithHeaders } from "@openrig/daemon/host-headers";
import { daemonFetch } from "../daemon-transport.js";
import { getOpenRigHome, readOpenRigEnv } from "../openrig-compat.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { spawnSync } from "node:child_process";
import { reportTmuxServerLimit, tmuxServerStartCommand } from "@openrig/daemon/tmux-server-start";
import { fileURLToPath } from "node:url";
import { assertLocalTmux, isLocalTmuxHost, readTmuxAttachCommand, readTmuxServerArgs } from "../tmux-attachment.js";
import { bindNativeSessionName, powershellQuote, windowsTileAttachArgv } from "@openrig/daemon/windows-launch";
import { createTerminalCommandSession } from "@openrig/daemon/terminal-cleanup";
import { shellQuote, shellWord } from "../cross-host-executor.js";

/** Creating a local watcher must address the selected local instance, including inherited servers. */
export async function chatroomTmuxSelection(client: Pick<DaemonClient, "baseUrl" | "get" | "isLocalInstance">): Promise<{ command: string[]; serverArgs: string[] }> {
  if (!isLocalTmuxHost(client.baseUrl)) throw new Error("A tmux watcher must be started on the selected daemon's machine.");
  await assertLocalTmux(client, "isolated", "The selected daemon's instance identity could not be confirmed locally; no watcher was created.");
  const response = await client.get<{ tmux?: { serverArgs?: unknown; command?: unknown } }>("/api/terminal/status");
  if (response.status >= 400 || response.data.tmux?.serverArgs === undefined) throw new Error("The selected daemon cannot report its tmux server; no watcher was created.");
  return { command: readTmuxAttachCommand(response.data.tmux.command), serverArgs: readTmuxServerArgs(response.data.tmux.serverArgs) };
}

export function chatroomWatcherCommand(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? [process.execPath, fileURLToPath(new URL("../index.js", import.meta.url))] : ["rig"];
}

/** tmux's arguments for the session that runs `rig chatroom watch`. The watcher goes to tmux as separate arguments, so
 *  tmux runs it without a shell and the rig name arrives as one argument; `--` keeps a name that starts with `-` from
 *  reading as an option. tmux reads the `-s` value as a format, where `##` is one `#` and a run of `#` before `[` is a
 *  style it keeps as written, so every other `#` is doubled and the session is `chatroom@<rig>`. Some tmux versions
 *  still change a session name (3.5a writes `_` for `:` and `.`, and escapes a backslash or a control character such
 *  as a newline or tab). `-P -F` returns the stable session ID because a printed
 *  escaped name is not necessarily usable as an exact target. */
export function chatroomWatchTmuxArgs(rig: string, watcher: readonly string[] = ["rig"], platform: NodeJS.Platform = process.platform): string[] {
  const session = `chatroom@${rig}`.replace(/#+(\[)?/g, (run, style?: string) => style ? run : run + run);
  return ["new-session", "-d", "-P", "-F", "#{session_id}", "-s", tmuxArg(session),
    // Stock psmux otherwise joins positional words into a shell command, losing
    // executable and script paths with spaces. `--` selects its direct argv mode.
    ...(platform === "win32" ? ["--"] : []),
    ...watcher.map(tmuxArg), "chatroom", "watch", "--", tmuxArg(rig)];
}

/** The printed attach line. The target is `<session>:`, the session alone: tmux reads a `-t` target as
 *  session:window.pane, so without the colon a name tmux kept a `.` in (tmux 3.7a and later keep it; 3.7 refuses it;
 *  earlier versions write `_`) is read as a window and a pane. Because the argument ends in `:`, a session name's final `;`
 *  needs no `\` here. It's quoted for a shell when it needs it, so a pasted line attaches to that exact session. */
export function chatroomAttachHint(session: string): string {
  return `Attach with: tmux attach -t ${shellWord(`${session}:`)}`;
}

/** tmux ends a command at an argument that ends in `;`, unless a `\` comes before it, so a final `;` gets that `\`. */
function tmuxArg(value: string): string {
  return value.endsWith(";") ? `${value.slice(0, -1)}\\;` : value;
}

interface RigSummary {
  id: string;
  name: string;
  nodeCount: number;
}

async function resolveRigId(client: DaemonClient, rigName: string): Promise<string> {
  const res = await client.get<RigSummary[]>("/api/rigs/summary");
  const matches = res.data.filter((r) => r.name === rigName);

  if (matches.length === 0) {
    throw new Error(`Rig '${rigName}' not found. List rigs with: rig ps`);
  }
  if (matches.length > 1) {
    throw new Error(`Rig '${rigName}' is ambiguous — ${matches.length} rigs share that name. Use a unique name or remove duplicates.`);
  }

  return matches[0]!.id;
}

// A poll that failed this way says nothing about the room: the daemon was slow to answer, refused the
// connection, or dropped it while restarting. `chatroom wait` retries it on its usual cadence until its own
// deadline. An HTTP error status or any other failure is real and ends the wait at once.
const TRANSIENT_CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"]);

function isTransientPollError(err: unknown): boolean {
  if (err instanceof DaemonTimeoutError) return true;
  return err instanceof DaemonConnectionError && err.causeCode !== undefined && TRANSIENT_CONNECTION_CODES.has(err.causeCode);
}

export function chatroomCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("chatroom").description("Chat room for rig communication");
  const getDeps = (): StatusDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  async function getClient(): Promise<DaemonClient | null> {
    const deps = getDeps();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  // chatroom send <rig> "message" [--sender <name>]
  cmd
    .command("send")
    .description("Post a message to a rig's chat room; the sender is this seat")
    .argument("<rig>", "Rig name")
    .argument("<message>", "Message to send")
    .option("--sender <name>", "(deprecated, ignored) the sender is derived from the seat env (X-OpenRig-Session); P21 made the chat route derive it from the transport header")
    .action(async (rig: string, message: string, _opts: { sender?: string }) => {
      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      // P21: no body sender — the daemon derives it from the transport header (X-OpenRig-Session,
      // stamped by DaemonClient from the seat env). A hardcoded 'cli' differing from the header would be
      // SUPERSEDED by it (transport:v1), not persisted (P18: the 409 mismatch is retired).
      const res = await client.post<Record<string, unknown>>(
        `/api/rigs/${encodeURIComponent(rigId)}/chat/send`,
        { body: message },
      );

      if (res.status >= 400) {
        console.error((res.data as Record<string, unknown>)["error"] ?? `Failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      // P21: echo the DERIVED seat identity (the env the daemon stamps as X-OpenRig-Session), not the
      // deprecated --sender flag — so the local confirmation matches what the chat route actually records.
      console.log(`[${readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME") ?? "you"}] ${message}`);
    });

  // chatroom history <rig> [--topic <name>] [--limit N] [--json]
  cmd
    .command("history")
    .description("Print a rig's chat messages and topic markers, with filters")
    .argument("<rig>", "Rig name")
    .option("--topic <name>", "Filter by topic")
    .option("--after <id>", "Messages after this message ID")
    .option("--since <timestamp>", "Messages since this timestamp")
    .option("--sender <name>", "Messages from this sender")
    .option("--limit <n>", "Limit results", "50")
    .option("--json", "JSON output")
    .action(async (rig: string, opts: { topic?: string; after?: string; since?: string; sender?: string; limit?: string; json?: boolean }) => {
      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      const params = new URLSearchParams();
      if (opts.topic) params.set("topic", opts.topic);
      if (opts.after) params.set("after", opts.after);
      if (opts.since) params.set("since", opts.since);
      if (opts.sender) params.set("sender", opts.sender);
      if (opts.limit) params.set("limit", opts.limit);

      const qs = params.toString();
      const res = await client.get<Array<Record<string, unknown>>>(
        `/api/rigs/${encodeURIComponent(rigId)}/chat/history${qs ? `?${qs}` : ""}`,
      );

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        console.error((res.data as { error?: string })?.error ?? `Failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      const messages = res.data;
      if (!Array.isArray(messages) || messages.length === 0) {
        console.log("No messages.");
        return;
      }

      for (const msg of messages) {
        const kind = msg["kind"] as string;
        if (kind === "topic") {
          console.log(`--- topic: ${msg["topic"]} ---`);
        } else {
          console.log(`[${msg["sender"]}] ${msg["body"]}`);
        }
      }
    });

  // chatroom watch <rig> [--tmux]
  cmd
    .command("watch")
    .description("Print a rig's chat messages as they arrive; --tmux runs it in its own tmux session")
    .argument("<rig>", "Rig name")
    .option("--tmux", "Run watch in a dedicated tmux session")
    .action(async (rig: string, opts: { tmux?: boolean }) => {
      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      if (opts.tmux) {
        const sessionName = `chatroom@${rig}`;
        try {
          const selected = await chatroomTmuxSelection(client);
          // Printed names can be escaped and cannot reliably address the session.
          // Its server-local immutable ID avoids name normalization and shell expansion.
          const child = [process.execPath, fileURLToPath(new URL("../chatroom-watch-child.js", import.meta.url)), getOpenRigHome(), client.baseUrl, rig];
          const created = await createTerminalCommandSession(sessionName, child, selected.serverArgs, selected.command);
          if (!/^\$\d+$/.test(created)) throw new Error("No stable tmux session ID returned");
          console.log(`Started watch in tmux session: ${sessionName} (${created})`);
          const quote = process.platform === "win32" ? powershellQuote : shellQuote;
          const target = process.platform === "win32" ? `=${sessionName}` : created;
          const attach = process.platform === "win32" && bindNativeSessionName(sessionName).marker
            ? windowsTileAttachArgv(selected.command[0]!, [...selected.command.slice(1), ...selected.serverArgs], sessionName, false, 30, true)
            : [...selected.command, ...selected.serverArgs, "attach", "-t", target];
          console.log(`Attach with: ${process.platform === "win32" ? "& " : ""}${attach.map(quote).join(" ")}`);
        } catch (error) {
          console.error(`Failed to create tmux session '${sessionName}': ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
        return;
      }

      // Direct SSE watch
      const url = `${client.baseUrl}/api/rigs/${encodeURIComponent(rigId)}/chat/watch`;
      try {
        await client.assertLocalOwner();
        // OPENRIG_URL's entrance (a sign-in door) wants its headers here too; a redirect isn't followed, so they go nowhere else.
        const door = openRigUrlHeaders(client.baseUrl);
        const redirect = redirectWithHeaders(door, undefined);
        const res = await daemonFetch(client.baseUrl)(url, {
          headers: { ...door, Accept: "text/event-stream" }, ...(redirect ? { redirect } : {}),
        });

        if (!res.ok || !res.body) {
          const redirected = openRigUrlRedirectProblem(door, res.status);
          console.error(redirected ? `Watch failed: ${redirected}` : `Watch failed (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (line.startsWith("data:")) {
              const data = line.slice(5).trim();
              try {
                const msg = JSON.parse(data) as { sender: string; body: string; kind: string; topic?: string; createdAt: string };
                if (msg.kind === "topic") {
                  console.log(`--- topic: ${msg.topic} ---`);
                } else {
                  console.log(`[${msg.sender}] ${msg.body}`);
                }
              } catch {
                // Skip malformed data lines
              }
            }
          }
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          console.error(`Watch error: ${(err as Error).message}`);
          process.exitCode = 1;
        }
      }
    });

  // chatroom topic <rig> <topic-name> [--body "text"]
  cmd
    .command("topic")
    .description("Start a new topic in a rig's chat room")
    .argument("<rig>", "Rig name")
    .argument("<topic-name>", "Topic name")
    .option("--body <text>", "Optional body text")
    .option("--sender <name>", "(deprecated, ignored) the sender is derived from the seat env (X-OpenRig-Session); the chat topic route derives it from the transport header")
    .action(async (rig: string, topicName: string, opts: { body?: string; sender?: string }) => {
      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      // P21: no body sender — the daemon derives it from the transport header (see chat/send).
      const res = await client.post<Record<string, unknown>>(
        `/api/rigs/${encodeURIComponent(rigId)}/chat/topic`,
        { topic: topicName, body: opts.body },
      );

      if (res.status >= 400) {
        console.error((res.data as Record<string, unknown>)["error"] ?? `Failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      console.log(`--- topic: ${topicName} ---`);
    });

  // chatroom wait <rig>
  cmd
    .command("wait")
    .description("Wait for the next matching message in a rig's chat room; exits 1 when --timeout passes")
    .argument("<rig>", "Rig name")
    .option("--after <id>", "Only messages after this ID")
    .option("--topic <name>", "Filter by topic")
    .option("--sender <name>", "Filter by sender")
    .option("--timeout <seconds>", "Timeout in seconds", "120")
    .option("--json", "JSON output")
    .action(async (rig: string, opts: { after?: string; topic?: string; sender?: string; timeout: string; json?: boolean }) => {
      // A NaN timeout would never expire and would poll with a ~1ms sleep.
      // Preserve numeric forms and legacy numeric prefixes (e.g. 30s) without truncating fractions.
      const numericTimeout = Number(opts.timeout);
      const timeoutSeconds = Number.isNaN(numericTimeout) ? Number.parseFloat(opts.timeout) : numericTimeout;
      if (opts.timeout.trim() === "" || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
        console.error(`--timeout must be a non-negative number of seconds; got '${opts.timeout}'`);
        process.exitCode = 1;
        return;
      }

      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      const timeoutMs = timeoutSeconds * 1000;
      const pollIntervalMs = 3000;

      // Without --after, include every ULID in the starting millisecond: an independently
      // generated random suffix could sort after a message that arrives in that same millisecond.
      let cursor = opts.after ?? "";
      if (!cursor) {
        const { encodeTime } = await import("ulid");
        cursor = encodeTime(Date.now() - 1, 10) + "ZZZZZZZZZZZZZZZZ";
      }

      // Build filter params
      const filterParams = new URLSearchParams();
      if (opts.topic) filterParams.set("topic", opts.topic);
      if (opts.sender) filterParams.set("sender", opts.sender);

      const start = Date.now();
      // The message of the last poll, when it failed transiently; null once a poll succeeds.
      let lastPollError: string | null = null;
      while (true) {
        // Check timeout BEFORE polling
        if (Date.now() - start >= timeoutMs) break;

        const params = new URLSearchParams(filterParams);
        if (cursor) params.set("after", cursor);

        const controller = new AbortController();
        const remainingForRequest = timeoutMs - (Date.now() - start);
        if (remainingForRequest <= 0) break;
        // Keep the command's deadline through headers and body consumption.
        // The client's own request timeout still bounds an unresponsive daemon.
        const timer = setTimeout(() => controller.abort(), Math.min(remainingForRequest, 2_147_483_647));
        let res: DaemonResponse<Array<Record<string, unknown>>> | null = null;
        try {
          res = await client.get<Array<Record<string, unknown>>>(
            `/api/rigs/${encodeURIComponent(rigId)}/chat/history?${params}`,
            { signal: controller.signal },
          );
          lastPollError = null;
        } catch (err) {
          if (controller.signal.aborted) break;
          if (!isTransientPollError(err)) throw err;
          // Announce the first failure of a run, then keep polling quietly.
          if (lastPollError === null) console.error(`A poll failed (${(err as Error).message}); retrying until the --timeout deadline.`);
          lastPollError = (err as Error).message;
        } finally {
          clearTimeout(timer);
        }
        if (controller.signal.aborted || Date.now() - start >= timeoutMs) break;

        if (res && res.status >= 400) {
          console.error((res.data as { error?: string })?.error ?? `Failed (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }

        if (res?.data && res.data.length > 0) {
          if (opts.json) {
            console.log(JSON.stringify(res.data));
          } else {
            for (const msg of res.data) {
              console.log(`[${msg["sender"]}] ${msg["body"]}`);
            }
          }
          return;
        }

        // Sleep with remaining timeout awareness
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
      }

      console.error(`Timed out after ${opts.timeout} seconds — no new messages matching filters.`);
      if (lastPollError !== null) {
        console.error(`The last poll failed (${lastPollError}), so new messages may have arrived without being seen.`);
      }
      process.exitCode = 1;
    });

  // chatroom clear <rig>
  cmd
    .command("clear")
    .description("Delete every message in a rig's chat room")
    .argument("<rig>", "Rig name")
    .action(async (rig: string) => {
      const client = await getClient();
      if (!client) return;

      let rigId: string;
      try {
        rigId = await resolveRigId(client, rig);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }

      const res = await client.post<{ ok: boolean; deleted: number }>(`/api/rigs/${encodeURIComponent(rigId)}/chat/clear`, {});

      if (res.status >= 400) {
        console.error(`Clear failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      console.log(`Cleared ${res.data.deleted} messages from ${rig} chatroom.`);
    });

  return cmd;
}
