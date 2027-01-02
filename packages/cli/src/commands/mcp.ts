import { Command } from "commander";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { conversationKey } from "@openrig/daemon/conversation-key";
import { DaemonClient } from "../client.js";
import { daemonMayAnswer, daemonStatusGuard, getDaemonStatus, getDaemonUrl, printStatusGuard, resolveConfiguredDaemonTarget } from "../daemon-lifecycle.js";
import { seatAddress } from "../mcp-caller-resolver.js";
import { createMcpServer, dropUnfilledSeat, MCP_TOOL_PROFILES, toolCallReporter, toolForGrantOperation, unfilledSeatText, type McpToolProfile, type UnfilledSeat } from "../mcp-server.js";
import { addGrant, McpHttpConfigError, mcpTokenFilePath, readGrantServiceHeader, readGrants, revokeGrant, rotateGrant, setGrantScope, startMcpHttpServer } from "../mcp-http.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

function parseGrantAllow(values: string[]): Record<string, string[]> {
  const objects = new Map<string, Set<string>>();
  for (const value of values) {
    const [object, actions, ...extra] = value.split(":");
    if (!object || !actions || extra.length > 0) {
      throw new Error(`--allow needs object:action[,action...], for example queue:list,show. Got ${JSON.stringify(value)}.`);
    }
    const allowed = objects.get(object) ?? new Set<string>();
    for (const action of actions.split(",")) {
      if (!toolForGrantOperation(object, action)) {
        throw new Error(`--allow does not recognize ${JSON.stringify(`${object}:${action}`)} as a supported object and action.`);
      }
      allowed.add(action);
    }
    objects.set(object, allowed);
  }
  return Object.fromEntries([...objects].map(([object, actions]) => [object, [...actions]]));
}

function withGrantLimits(command: Command): Command {
  return command
    .option("--allow <object:actions>", "Offer only these object actions, for example queue:list,show (repeatable)",
      (value: string, previous: string[] = []) => [...previous, value])
    .option("--peer <seats...>", "Exact member@rig destinations for a grant scoped with --allow");
}

function grantLimits(opts: { allow?: string[]; peer?: string[] }) {
  const peerSeats = opts.peer?.flatMap(value => value.split(","));
  if (peerSeats?.some(value => !seatAddress.safeParse(value).success)) {
    throw new Error("--peer needs member@rig addresses.");
  }
  return {
    ...(opts.allow && { objects: parseGrantAllow(opts.allow) }),
    ...(peerSeats && { peerSeats: [...new Set(peerSeats)] }),
  };
}

/**
 * `rig mcp serve` — start MCP server wrapping the daemon API.
 * @param depsOverride - injectable deps for testing
 * @returns Commander command
 */
export function mcpCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("mcp").description("MCP server for agent integration");
  const getDepsF = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .command("serve")
    .description("Start MCP server (stdio transport, or Streamable HTTP with --http)")
    .option("--port <port>", "Daemon port override")
    .option("--http", "Serve over Streamable HTTP at /mcp instead of stdio")
    .option("--bind <host:port>", "With --http: where to listen (default 127.0.0.1:7437). Beyond loopback needs a grant (rig mcp token add)")
    .option("--grant-service <url>", "With --http: check each request's key with the grant service at this URL instead of the token file")
    .option("--grant-service-header-file <path>", "With --grant-service: a file holding one 'Name: value' header to send with each grant request")
    .option("--task-destination <seat>", "With --http --grant-service: operator-configured local team seat for external requests that omit destination")
    .option("--oauth-resource <url>", "With --grant-service and --oauth-issuer: the public https URL clients reach this server as (its path ends in /mcp), for OAuth discovery")
    .option("--oauth-issuer <url>", "With --oauth-resource: the OAuth authorization server that issues the keys --grant-service checks")
    .option("--front-door", "Serve a person's agent in their own app: it hands the team work and brings the team's questions to the person, instead of working its inbox as a member")
    .option("--tool-profile <profile>", "Stdio: which tools to list. full (default) lists every tool; lean lists the 11 a person's own assistant uses to hand the team work, follow it, answer its questions and message a seat. Independent of --front-door")
    .option("--wait-ceiling <seconds>", "The longest one rig_queue_wait call may wait (default 45). Raise it only for clients that allow longer tool calls: a raised tool timeout, or progress notifications they honour")
    .addHelpText("after", `
Both MCP protocol revisions are served, over stdio and --http alike: clients on 2026-07-28 (which may start with
server/discover) and clients that open with 2025's initialize handshake.

An empty OPENRIG_SESSION_NAME, or one an app passed on unfilled (such as \${user_config.seat}), means no seat: the
server acts as none, never as a seat named after the placeholder or one inherited as RIGGED_SESSION_NAME. With no
seat, messages, new tasks and chat still go through as an unknown sender, each with a note on what is known (why there's
no seat, and how the MCP client describes itself). Over stdio, a task created with returnRoute auto gets an address of
this conversation's own: the team's questions about it come there, and the server claims and answers them as that
address. Any other task is followed by its qitemId, since there's no return address. Claiming, updating, handing off or
deciding any other item needs a seat.

OPENRIG_SEATS, a comma-separated list, names further seats beside OPENRIG_SESSION_NAME (a grant does the same with rig mcp
token add --seats). Then each conversation behind this one connection can act as its own seat, with its own requests,
claims and answers: it calls rig_join for its seat's handle and passes the handle as as on its calls. A call without as
acts as OPENRIG_SESSION_NAME, and its result says so and how to choose another. A connection with one seat is unchanged.
A handle comes from the connection's credential and seats, not from the conversation, so it works in any conversation
configured the same way: two chats on one configuration can use each other's handles, and each keeping its own is what
keeps them apart. Where conversations must not act as each other's seats, give them separate grants or configurations.

rig_queue_wait waits for new work addressed to the seat, then returns it: an agent that calls it again after each answer
picks up its own work without a person checking in. It waits 45 seconds a call by default; --wait-ceiling raises the most
one call may wait, for clients that allow longer tool calls.

--tool-profile chooses which tools the stdio server lists; it never changes what a call may do. full, the default, lists
every tool. lean lists rig_queue_create, show, list, claim and update, rig_team, rig_whoami, rig_artifact_read,
rig_seat_decide_permission, rig_send and rig_chatroom_send: what a person's own assistant uses to hand the team work,
follow it, answer the team's questions, and message a seat or a rig's chat even with no seat. A seat that works items
without a shell (waiting, handing off, unclaiming, reading context) needs full. --front-door chooses the instructions
and lists every tool unless --tool-profile lean is given too.

With --http and no token file, the server stays on loopback and acts as OPENRIG_SESSION_NAME, declared and not
authenticated, like stdio. Once a grant exists (rig mcp token add), every request needs its bearer credential, loopback
included, and each caller acts as its grant's seat within its rigs and roots. Add a grant before reaching the port
through a tunnel or proxy: they arrive on loopback too. If the token file then goes missing or can't be read, every
request is refused; serving unauthenticated again takes a restart with no token file. TLS comes from the tunnel or
proxy, not from this server.

With --grant-service, every request needs a key the grant service issued, checked with that service on each request
for this daemon's instance (its self id); the token file isn't read. A caller acts as the seat its grant names, which
must already exist here (created is enough; it needn't have been launched), and reaches only what the grant names. If
the grant service can't answer, the request is refused.

With --task-destination <member@rig>, external callers can send their first task without knowing a seat address.
Supply the intended receiver from trusted operator configuration for this server, never from a caller's input.
On every omitted destination, the receiver must be exactly one existing local node and within that request's grant.
Missing, ambiguous or forbidden receivers cause no write. This option doesn't grant access or select a receiver from
topology, names or task history. Explicit destinations keep their existing behavior; local and member calls still
require destination. A server with multiple teams needs a receiver valid for the calling grant, or explicit destinations.

With --grant-service, --oauth-resource and --oauth-issuer (both or neither) add OAuth discovery (RFC 9728) for clients
that sign in with OAuth. The resource is the public URL this server is reached as, and the issuer is the authorization
server that issues the keys --grant-service checks. GET /.well-known/oauth-protected-resource<resource path> then answers
with both, exactly as given, without a credential or a call to the grant service, and every 401 points there. Both must
be https with no userinfo, query or fragment, written as a URL writes them (a lowercase host, no default port). /mcp
stays the endpoint; a proxy in front forwards the metadata path unchanged.`)
    .action(async (opts: { port?: string; http?: boolean; bind?: string; grantService?: string; grantServiceHeaderFile?: string; taskDestination?: string; oauthResource?: string; oauthIssuer?: string; frontDoor?: boolean; toolProfile?: string; waitCeiling?: string }) => {
      const deps = getDepsF();
      const unfilledSeat = dropUnfilledSeat();
      if (unfilledSeat) console.error(`rig mcp serve: ${unfilledSeatText(unfilledSeat)}; serving with no seat until it names this app's address on the team.`);

      if (!opts.http && (opts.grantService || opts.grantServiceHeaderFile)) {
        console.error("--grant-service and --grant-service-header-file need --http");
        process.exitCode = 1;
        return;
      }
      if (opts.grantServiceHeaderFile && !opts.grantService) {
        console.error("--grant-service-header-file needs --grant-service");
        process.exitCode = 1;
        return;
      }
      if (opts.taskDestination !== undefined && !(opts.http && opts.grantService)) {
        console.error("--task-destination needs --http --grant-service");
        process.exitCode = 1;
        return;
      }
      if ((opts.oauthResource === undefined) !== (opts.oauthIssuer === undefined)) {
        console.error("--oauth-resource and --oauth-issuer go together: give both, or neither");
        process.exitCode = 1;
        return;
      }
      const oauth = opts.oauthResource !== undefined && opts.oauthIssuer !== undefined ? { resource: opts.oauthResource, issuer: opts.oauthIssuer } : undefined;
      if (oauth && !(opts.http && opts.grantService)) {
        console.error("--oauth-resource and --oauth-issuer need --http --grant-service");
        process.exitCode = 1;
        return;
      }

      // OPENRIG_MCP_TOOL_PROFILE chooses it when --tool-profile isn't given: a plugin's manifest sets the variable, not the flag,
      // so an older CLI that doesn't know the flag still starts (with every tool) instead of exiting.
      // An unknown value there is said and the default served: an environment set elsewhere never stops the server. An unknown
      // --tool-profile, typed on this command, is refused as before.
      const fromEnv = process.env.OPENRIG_MCP_TOOL_PROFILE?.trim() || undefined;
      const envProfile = fromEnv !== undefined && !(MCP_TOOL_PROFILES as readonly string[]).includes(fromEnv)
        ? (console.error(`Warning: OPENRIG_MCP_TOOL_PROFILE is ${JSON.stringify(fromEnv)}, not ${MCP_TOOL_PROFILES.join(" or ")}; serving the default (full).`), undefined)
        : fromEnv;
      let toolProfile = opts.toolProfile ?? envProfile;
      if (opts.toolProfile !== undefined && !(MCP_TOOL_PROFILES as readonly string[]).includes(opts.toolProfile)) {
        console.error(`--tool-profile takes ${MCP_TOOL_PROFILES.join(" or ")}`);
        process.exitCode = 1;
        return;
      }
      // A profile from the environment means nothing over HTTP and is left aside quietly.
      if (opts.toolProfile === undefined && opts.http) toolProfile = undefined;
      // Over HTTP each caller's grant decides what it's offered, so a profile there means nothing: said once, and the server starts.
      if (toolProfile !== undefined && opts.http) {
        console.error("Note: --tool-profile applies to the stdio server; over --http each caller's grant decides its tools, so it's ignored here.");
        toolProfile = undefined;
      }

      let queueWaitCeilingSeconds: number | undefined;
      if (opts.waitCeiling !== undefined) {
        queueWaitCeilingSeconds = Number(opts.waitCeiling);
        if (!Number.isInteger(queueWaitCeilingSeconds) || queueWaitCeilingSeconds < 1 || queueWaitCeilingSeconds > 3600) {
          console.error("--wait-ceiling takes a whole number of seconds from 1 to 3600");
          process.exitCode = 1;
          return;
        }
      }

      let daemonUrl: string;
      if (opts.port) {
        const daemonPort = parseInt(opts.port, 10);
        if (Number.isNaN(daemonPort)) {
          console.error("Invalid port number");
          process.exitCode = 1;
          return;
        }
        if (daemonPort < 1 || daemonPort > 65535) {
          console.error(`Warning: daemon port ${daemonPort} is outside [1, 65535]; MCP will start, but daemon tool calls may fail. Check --port.`);
        }
        daemonUrl = `http://127.0.0.1:${daemonPort}`;
      } else {
        const status = await getDaemonStatus(deps.lifecycleDeps);
        if (daemonMayAnswer(status)) {
          daemonUrl = getDaemonUrl(status);
        } else if (opts.http || readOpenRigEnv("OPENRIG_URL", "RIGGED_URL") !== undefined) {
          daemonStatusGuard(status);
          return;
        } else {
          // An app starts its stdio server when the app starts, often before the daemon. Exiting would leave the app
          // without these tools until it reconnects, so serve anyway: aimed at the endpoint the status names, else this
          // home's configured one, each call reaches the daemon once it answers there.
          printStatusGuard(status);
          daemonUrl = getDaemonUrl(status.port !== undefined ? status : { state: status.state, ...resolveConfiguredDaemonTarget() });
          console.error(`rig mcp serve: serving anyway. Tool calls go to the daemon at ${daemonUrl} and fail until it answers there.`);
        }
      }

      if (opts.http) {
        await serveHttp(daemonUrl, opts.bind ?? "127.0.0.1:7437", opts.grantService, opts.grantServiceHeaderFile, oauth, opts.taskDestination, opts.frontDoor === true, unfilledSeat, queueWaitCeilingSeconds);
        return;
      }
      const client = deps.clientFactory(daemonUrl);
      let finish!: () => void;
      const closed = new Promise<void>((resolve) => { finish = resolve; });
      process.stdin.once("end", finish);
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
      // Serves the protocol revision the client opens with: 2026-07-28 per request, or 2025's initialize handshake.
      // The stdio server runs as a child of the app's conversation, so it can derive that conversation's key (slice 15).
      const served = serveStdio(() => createMcpServer(client, { frontDoor: opts.frontDoor === true, ...(unfilledSeat ? { unfilledSeat } : {}), conversationKey,
        ...(toolProfile ? { toolProfile: toolProfile as McpToolProfile } : {}), countToolCall: toolCallReporter(client),
        ...(queueWaitCeilingSeconds !== undefined ? { queueWaitCeilingSeconds } : {}) }), { onerror: (err) => console.error(`rig mcp serve: ${err.message}`) });
      try {
        // EOF is a normal stdio disconnect, not an unresolved top-level await.
        if (process.stdin.readableEnded) finish();
        await closed;
      } finally {
        process.stdin.removeListener("end", finish);
        process.removeListener("SIGINT", finish);
        process.removeListener("SIGTERM", finish);
        await served.close();
      }
    });

  cmd
    .command("calls")
    .description("How often each MCP tool was called, per hour, by profile and outcome (counts only), as the daemon rig mcp serve reports to keeps them")
    .option("--since <hour>", "From this hour on, YYYY-MM-DDTHH in UTC (default: every kept hour, up to 90 days)")
    .option("--json", "Print the daemon's answer as JSON")
    .addHelpText("after", `
rig mcp serve reports each tool call to the daemon it talks to (this machine's, or the one OPENRIG_URL names), which keeps
the count: its tool, the profile it was listed under (full or lean on stdio, http over --http), and how it ended (ok, or
its refusal code, error or exception). No arguments, bodies, callers or ids are kept, and nothing goes anywhere else.
Counts are evidence for decisions about the tool set, not a reason to remove a rare tool.`)
    .action(async (opts: { since?: string; json?: boolean }) => {
      const deps = getDepsF();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;
      const query = opts.since !== undefined ? `?since=${encodeURIComponent(opts.since)}` : "";
      const response = await deps.clientFactory(getDaemonUrl(daemon)).get<{ ok?: boolean; error?: string;
        counts?: Array<{ hour: string; tool: string; profile: string; code: string; calls: number }>; truncated?: boolean }>(`/api/mcp/tool-calls${query}`);
      if (opts.json) {
        console.log(JSON.stringify(response.data, null, 2));
      } else if (response.status >= 400 || !Array.isArray(response.data?.counts)) {
        console.error(response.data?.error ?? `MCP call counts unavailable (HTTP ${response.status})`);
      } else if (response.data.counts.length === 0) {
        console.log("No MCP tool calls counted in that time.");
      } else {
        for (const row of response.data.counts) console.log(`${row.hour}  ${row.tool}  ${row.profile}  ${row.code || "ok"}  ${row.calls}`);
        if (response.data.truncated) console.log("(more: narrow with --since)");
      }
      if (response.status >= 400) process.exitCode = 1;
    });

  const token = cmd.command("token").description("Grants for rig mcp serve --http: who may connect, as which seat, reaching what");
  withGrantLimits(token.command("add <name>"))
    .description("Add a grant and print its token once; only the token's hash is stored")
    .requiredOption("--seat <session>", "The seat this caller acts as (its rows' source)")
    .option("--rig <name...>", "Rigs whose seats and work this caller may reach")
    .option("--root <name...>", "Shared file roots (OPENRIG_FILES_ALLOWLIST names) whose artifacts it may read")
    .option("--workspace", "Also read the work tree and context (rig_slices, rig_mission, rig_context_*)")
    .option("--owner", "An owner grant: every tool and object, like the local owner")
    .option("--person <entity_id>", "The registered person (rig gateway human list) this connection may answer for with rig_question_list and rig_question_answer, and request late answers for. Use only what the person explicitly says or requests. Never inferred from the seat or --owner")
    .option("--seats <sessions...>", "Further seats this connection may act as, one conversation at a time: each conversation chooses its seat with rig_join. Without it, every call acts as --seat")
    .action(async (name: string, opts: { seat: string; rig?: string[]; root?: string[]; workspace?: boolean; owner?: boolean; person?: string; allow?: string[]; peer?: string[]; seats?: string[] }) => {
      const file = mcpTokenFilePath();
      try {
        const limits = grantLimits(opts);
        if (limits.peerSeats && !limits.objects) throw new Error("--peer needs an --allow scope.");
        const issued = await addGrant(file, { name, seat: opts.seat, rigs: opts.rig ?? [], roots: opts.root ?? [], workspace: opts.workspace === true, owner: opts.owner === true,
          ...limits,
          ...(opts.seats !== undefined ? { seats: opts.seats.flatMap((s) => s.split(",")) } : {}),
          ...(opts.person !== undefined ? { person: opts.person } : {}) });
        console.log(`Token for ${name}, shown once (only its hash is kept in ${file}):`);
        console.log(issued);
        console.log(`The client sends it as: Authorization: Bearer <token>. Revoke it with: rig mcp token revoke ${name}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
  withGrantLimits(token.command("set <name>"))
    .description("Replace the specified scope fields for an existing token, taking effect on its next request")
    .option("--seat <session>", "The seat this caller acts as")
    .action(async (name: string, opts: { seat?: string; allow?: string[]; peer?: string[] }) => {
      try {
        const { before, after } = await setGrantScope(mcpTokenFilePath(), name, {
          ...(opts.seat !== undefined && { seat: opts.seat }), ...grantLimits(opts),
        });
        console.log(`Before: ${JSON.stringify(before)}\nAfter: ${JSON.stringify(after)}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
  token
    .command("list")
    .description("List grants (never their tokens or hashes)")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean }) => {
      const file = mcpTokenFilePath();
      let grants;
      try { grants = readGrants(file); } catch (err) { console.error((err as Error).message); process.exitCode = 1; return; }
      const shown = (grants ?? []).map(({ tokenSha256: _hash, ...grant }) => grant);
      if (opts.json) { console.log(JSON.stringify({ configured: grants !== null, file, grants: shown }, null, 2)); return; }
      if (grants === null) { console.log(`No grants: rig mcp serve --http serves loopback only, unauthenticated (${file} doesn't exist).`); return; }
      if (shown.length === 0) console.log(`No grants left in ${file}: every HTTP request is refused until one is added.`);
      for (const grant of shown) {
        const actions = grant.objects && Object.entries(grant.objects).map(([object, allowed]) =>
          `${object}:${Array.isArray(allowed) ? allowed.join(",") : "(invalid)"}`).join(" ");
        const limits = grant.objects !== undefined ? `; allow ${actions || "(none)"}` : "";
        const peers = grant.peerSeats !== undefined ? `; peers ${Array.isArray(grant.peerSeats) ? grant.peerSeats.join(", ") || "(none)" : "(invalid)"}` : "";
        console.log(`${grant.name}: seat ${grant.seat}${grant.owner ? ", owner" : ""}; rigs ${grant.rigs.join(", ") || "(none)"}; roots ${grant.roots.join(", ") || "(none)"}${grant.workspace ? "; workspace" : ""}${grant.person ? `; answers for ${grant.person}@external` : ""}${limits}${peers}`);
      }
    });
  token
    .command("revoke <name>")
    .description("Remove a grant: its next request is refused. Work it already handed over stays with its owners")
    .action(async (name: string) => {
      try {
        if (!(await revokeGrant(mcpTokenFilePath(), name))) { console.error(`No grant named ${name}.`); process.exitCode = 1; return; }
        console.log(`Revoked ${name}: its next request is refused. Its rows and records stay.`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
  token
    .command("rotate <name>")
    .description(
      "Issue a new token for an existing file-backed grant, keeping its name, seat, scopes, flags and createdAt; clients must switch to the new token, the old one stops working at the next authentication, and rotation does not cancel work already authorized",
    )
    .action(async (name: string) => {
      try {
        const issued = await rotateGrant(mcpTokenFilePath(), name);
        console.log(`New token for ${name}, shown once (only its hash is kept):`);
        console.log(issued);
        console.log("Clients must switch to it: the previous token stops matching at the next authentication, and rotation does not cancel work already authorized.");
        console.log("File-backed grants only: tokens behind --grant-service and provider credentials are not rotated here.");
        console.log(`Revoke with: rig mcp token revoke ${name}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  return cmd;
}

async function serveHttp(daemonUrl: string, bind: string, grantService?: string, grantServiceHeaderFile?: string,
  oauth?: { resource: string; issuer: string }, taskDestination?: string, frontDoor = false, unfilledSeat?: UnfilledSeat,
  queueWaitCeilingSeconds?: number): Promise<void> {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(bind);
  if (!match) {
    console.error(`--bind takes host:port (for example 127.0.0.1:7437 or [::1]:7437), not ${bind}`);
    process.exitCode = 1;
    return;
  }
  const host = match[1]!.replace(/^\[|\]$/g, "");
  const tokenFile = mcpTokenFilePath();
  let served;
  try {
    const header = grantServiceHeaderFile ? readGrantServiceHeader(grantServiceHeaderFile) : undefined;
    served = await startMcpHttpServer({ daemonUrl, host, port: Number(match[2]), tokenFile, taskDestination, frontDoor,
      ...(unfilledSeat ? { unfilledSeat } : {}), ...(queueWaitCeilingSeconds !== undefined ? { queueWaitCeilingSeconds } : {}),
      ...(grantService ? { grantService: { url: grantService, ...(header ? { header } : {}) } } : {}), ...(oauth ? { oauth } : {}) });
  } catch (err) {
    console.error(err instanceof McpHttpConfigError ? err.message : `Can't serve on ${bind}: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const seat = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim();
  console.error(grantService
    ? `OpenRig MCP over HTTP at ${served.url}: each request needs a key from the grant service, checked with ${grantService}.`
    : served.authenticated
    ? `OpenRig MCP over HTTP at ${served.url}: each request needs a bearer credential from ${tokenFile}.`
    : `OpenRig MCP over HTTP at ${served.url}: no grants, so loopback only, acting as ${seat || "no seat"}, declared and not authenticated. Add a grant (rig mcp token add) before reaching it through a tunnel or proxy.`);
  if (oauth) console.error(`OAuth discovery names ${oauth.resource}, issued by ${oauth.issuer}.`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await served.close();
}
