import { Command } from "commander";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { displayLine } from "@openrig/daemon/text-cut";
import { DaemonClient, operatorAuthHeaders, type DaemonResponse } from "../client.js";
import { renderCaughtTransportError } from "../cli-error.js";
import { shellQuote, shellWord } from "../cross-host-executor.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard, type LifecycleDeps } from "../daemon-lifecycle.js";
import { resolveSenderSession } from "../sender-identity.js";
import { realDeps } from "./daemon.js";

export interface NetworkDeps {
  lifecycleDeps: LifecycleDeps;
  clientFactory: (url: string) => Pick<DaemonClient, "get" | "post">;
  readTokenFile?: (path: string) => string;
  /** `rig network enroll --code-file`: the one-time code, read from the file the person named. */
  readCodeFile?: (path: string) => string;
  /** `rig network enroll --code-stdin`: all of standard input, read only when that flag is given. */
  readStdin?: () => Promise<string>;
}

interface Binding {
  id: string; localSession: string; hubUrl: string;
  /** The seat's address on the network (pod-seat@rig@location), its connection (con_…) and its network, as the hub answered. */
  hubSeat: string; connectionId?: string | null; networkId?: string | null; state: string; stateReason: string | null;
  lastContactAt: string | null; lastError: string | null; unencrypted?: boolean;
  /** Hub items someone else closed before this binding's result reached them. */
  closedElsewhere?: Array<{ hubItem: string; localItem: string }>;
  nodeId?: string;
  createdAt?: string;
  installationId?: string | null;
  accountInstallationId?: string | null;
  provider?: { id: string; installation: string; participant: string; remoteInstallation?: string } | null;
  participantName?: string | null;
  credentialCleanup?: "pending" | "complete";
  providerRemoval?: "pending" | "confirmed" | "unconfirmed" | "superseded" | null;
  providerRemovalReason?: string | null;
  /** For an ended binding made through the account: whether the account confirmed it stopped listing the name. */
  accountRemoval?: "confirmed" | "unconfirmed" | "old-installation" | null;
  /** For a binding made through an enrollment: which one, its network when known, and whether it was unenrolled. */
  network?: { enrollment: string; network: Network | null; ended?: boolean } | null;
  /** The seat's standing instructions for its network, which OpenRig gives it: not given yet, given (in its queue, not read
   *  yet), read (the seat claimed or closed them), or closed some other way. Null before the binding has its ids. */
  instructions?: { item: string | null; state: "not_given" | "given" | "read" | "closed"; at: string | null; closedAs?: string | null; withoutGuidance?: boolean } | null;
  /** A seat on an account's network whose name breaks the network's rule: why, in the rule's words. */
  held?: string | null;
  /** An active binding whose seat was removed or archived here: what to do, carry it or end it. */
  retired?: string | null;
}

/** Where an active binding's standing instructions stand, on their own line: given isn't read. */
function instructionsNote(b: Binding): string {
  const i = b.instructions;
  // A held seat takes no network work until it's renamed, and its last error says why.
  if (!i || b.state !== "active" || b.held || b.retired) return "";
  const at = i.at ? ` ${i.at}` : "";
  if (i.state === "not_given") return "\n  standing instructions: not given yet; OpenRig gives them on the connector's next pass";
  // Given without the network's sharing guidance, because the hub's answer couldn't be read: OpenRig reads it again.
  const without = i.withoutGuidance ? "; without the network's sharing guidance, which OpenRig reads again" : "";
  if (i.state === "given") return `\n  standing instructions: given${at}, not read yet (rig queue show ${i.item})${without}`;
  if (i.state === "read") return `\n  standing instructions: read by the seat${at} (${i.item})`;
  return `\n  standing instructions: ${i.closedAs ?? "closed"} without being read (${i.item})`;
}

interface Network { id: string; handle: string | null; label: string | null }

/** Account-sent text as one plain line: terminal escapes gone, and control, format (bidi) and line-break characters read as a
 *  space, so a network's names can't split or restyle the line OpenRig prints them on. It is the daemon's own rule (text-cut.ts
 *  displayLine), so an emoji keeps its joiner and the name printed here is the name the daemon matches. */
const plainLine = (text: string): string => displayLine(text);
/** A network as a person reads it: its label and handle, else its id. Each is the account's text, so each prints as a plain line;
 *  the daemon matches a name copied from here (displayLine). */
const networkName = (network: Network): string => {
  const handle = network.handle ? plainLine(network.handle) : "";
  return `${plainLine(network.label ?? "") || plainLine(network.id)}${handle ? ` (${handle})` : ""}`;
};
/** " in <network>" when the network is known; nothing otherwise, so one enrollment reads as it always has. */
const inNetwork = (network: Network | null | undefined): string => (network ? ` in ${networkName(network)}` : "");

/** The network writes can wait on the account, which the daemon bounds at 30 s in all; the CLI waits past that so the
 *  account's own answer is shown rather than a daemon timeout. */
const ACCOUNT_WRITE_TIMEOUT_MS = 45_000;

const accountNote = (b: Binding): string => {
  if (b.accountRemoval === "unconfirmed" && b.network?.ended) return `\n  couldn't confirm the account dropped ${b.participantName}: its network was unenrolled here, so remove it on the account page`;
  if (b.accountRemoval === "unconfirmed") return `\n  couldn't confirm the account dropped ${b.participantName}: run rig network disconnect ${b.id} again`;
  if (b.accountRemoval === "old-installation") return `\n  ${b.participantName} may still be listed under the old installation: remove it on the account page`;
  if (b.providerRemoval === "pending") return "\n  provider removal pending; the connection provider has not confirmed it";
  if (b.providerRemoval === "unconfirmed") return "\n  provider removal unconfirmed; check the connection provider";
  if (b.providerRemoval === "superseded") return "\n  provider removal superseded; this revision was not confirmed removed";
  if (b.providerRemoval === "confirmed" && !b.accountRemoval) return "\n  provider removal confirmed";
  return "";
};

interface Installation { id: string; site: string; installationId: string; name: string | null; network?: Network | null; inventorySharing?: "on" | "off" | null }

const enrolled = (i: Installation) => `Enrolled at ${i.site}${inNetwork(i.network)} as installation ${i.name ?? i.installationId} (${i.id})`;

/** What the fleet inventory export last did for one enrollment (the daemon's `inventory.installations` entry). */
interface InventoryStatus {
  installation: string; state: string; reason: string | null; lastAcceptedAt: string | null; nextAt: string | null;
  sent: { origins: number; complete: number; expected: number; seats: number; bytes: number } | null;
  sharing?: { choice: "on" | "off" | null; ownAccount: boolean | null; mode: string | null };
}

/** Why an enrollment's fleet inventory isn't shared, from the export's reason. */
const notSharedWhy = (s: InventoryStatus): string => {
  switch (s.reason) {
    case null: return "";
    case "chosen_off": return " (you turned sharing off)";
    case "not_own_network": return " (not chosen, and this isn't a network you own)";
    default: return ` (not chosen, and whether this is a network you own isn't known: ${s.reason})`;
  }
};

/** The person's sharing choice for an enrollment's fleet inventory, and how to change it. */
export function sharingLine(i: Pick<Installation, "id" | "network" | "inventorySharing">): string {
  // The enrollment id: two enrollments can share a handle, and then a command naming it would be refused as ambiguous.
  const ref = i.id;
  if (i.inventorySharing === "on") return `Fleet inventory: shared with this network, so its account page shows this machine's registered machines, rigs and seats. To stop: rig network sharing ${ref} off.`;
  if (i.inventorySharing === "off") return `Fleet inventory: not shared with this network, as you chose. To share it: rig network sharing ${ref} on.`;
  return `Fleet inventory: not shared unless you choose to, except on a network you own while your account has this machine registered as your own computer. To share it with this network: rig network sharing ${ref} on.`;
}

/** One line under an enrollment: whether the account took the fleet inventory, and when it's sent next. */
export function inventoryLine(s: InventoryStatus | undefined): string {
  if (!s) return "";
  const next = s.nextAt ? `; next ${s.nextAt}` : "";
  const what = s.sent ? `${s.sent.origins} of ${s.sent.expected} machines (${s.sent.complete} read whole), ${s.sent.seats} seats` : "";
  switch (s.state) {
    case "pending": return "\n  fleet inventory: not sent yet";
    case "accepted": return `\n  fleet inventory: accepted ${s.lastAcceptedAt}${s.sharing?.mode === "own" ? " (sent as your own network)" : s.sharing?.mode === "chosen" ? " (sent because you chose to share it)" : ""}, ${what}${next}`;
    case "not_sent": return `\n  fleet inventory: not shared${notSharedWhy(s)}${next}`;
    case "not_shared": return `\n  fleet inventory: not shared, and the account holds none of it${notSharedWhy(s)}${next}`;
    case "older": return `\n  fleet inventory: the account already had a newer one${next}`;
    case "unsupported": return `\n  fleet inventory: this account doesn't take it yet; asking again hourly${next}`;
    case "stopped": return "\n  fleet inventory: stopped; the account no longer recognizes this installation (enroll again to resume)";
    case "throttled": return `\n  fleet inventory: the account asked to wait${next}`;
    default: return `\n  fleet inventory: ${s.state}${s.reason ? ` (${s.reason})` : ""}${next}`;
  }
}

/** A secret read from a file the person named, trimmed. It must be a regular file; one others can read is used, with a
 *  note that names the file and never what's in it. */
function readSecretFile(path: string, noteEnd: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`${path} isn't a regular file.`);
  if ((stat.mode & 0o077) !== 0) console.error(`Note: ${path} can be read by other users of this machine${noteEnd}`);
  return readFileSync(path, "utf8").trim();
}

/** The participant's token, read from the file the account gave the person. */
const defaultReadTokenFile = (path: string): string => readSecretFile(path, "; OpenRig keeps its own private copy.");

/** The one-time enrollment code, read from a file so it stays out of shell history and process listings. */
const defaultReadCodeFile = (path: string): string => readSecretFile(path, ".");

/** All of standard input. A terminal gets a one-line prompt on stderr, since it waits for the person to type. */
async function defaultReadStdin(): Promise<string> {
  if (process.stdin.isTTY) console.error("Reading the one-time code from standard input; end it with Ctrl-D.");
  process.stdin.setEncoding("utf8");
  let data = "";
  for await (const chunk of process.stdin) data += chunk as string;
  return data;
}

/** A hub URL as status prints it: a query string or a fragment can carry a credential the person pasted, so neither is
 *  shown. The daemon's queue text and whoami hide them the same way. */
export function shownHubUrl(hubUrl: string): string {
  try {
    const url = new URL(hubUrl);
    const hidden = [url.search && "query", url.hash && "fragment"].filter(Boolean).join(" and ");
    if (!hidden) return hubUrl;
    url.search = "";
    url.hash = "";
    return `${url.toString()} (${hidden} hidden)`;
  } catch {
    return hubUrl;
  }
}

function line(b: Binding): string {
  const cleanup = b.credentialCleanup === "pending" ? "\n  credential cleanup pending; the connector will retry" : "";
  const contact = b.lastContactAt ? `last contact ${b.lastContactAt}` : "no contact yet";
  const state = b.state === "active" ? contact : `${b.state}${b.stateReason ? ` (${b.stateReason})` : ""}`;
  const plain = b.unencrypted ? "  UNENCRYPTED (http, allowed for this binding)" : "";
  const conflicts = (b.closedElsewhere ?? []).map((c) => `\n  hub item ${c.hubItem} was closed elsewhere before its result arrived; the result stays on ${c.localItem}`).join("");
  const through = b.network?.network ? `  in ${networkName(b.network.network)}` : b.networkId ? `  in ${b.networkId}` : "";
  // A binding the hub hasn't given its ids yet takes no work: said where the person reads the binding.
  const ids = b.state === "active" && (b.connectionId === null || b.networkId === null) ? "  waiting for the hub's ids" : "";
  // A seat removed or archived here (a rename's rig down and up) works none of its requests until the binding is carried.
  const retired = b.retired ? `\n  ${b.retired}` : "";
  return `${b.id}  ${b.localSession} -> ${b.hubSeat} at ${shownHubUrl(b.hubUrl)}${through}${plain}${ids}  ${state}${b.lastError && b.state === "active" ? `  last error: ${b.lastError}` : ""}${retired}${instructionsNote(b)}${conflicts}${accountNote(b)}${cleanup}`;
}

/** An exact local connection identity, never a display name or a claim about the hub's thread: the participant is its
 *  connection, not its address, which a rename moves. A binding without its connection yet, or a row missing these
 *  fields, stays separate. A replaced enrollment can keep its local id but change its account id. */
function connectionIdentity(b: Binding): string | null {
  if (!b.nodeId || !b.connectionId || b.installationId === undefined || b.accountInstallationId === undefined || b.provider === undefined
    || (b.installationId && !b.accountInstallationId)) return null;
  return JSON.stringify([b.nodeId, b.connectionId, b.installationId, b.accountInstallationId,
    b.provider ? [b.provider.id, b.provider.installation, b.provider.participant, b.provider.remoteInstallation ?? null] : null]);
}

/** Human status leads each connection with its current binding. Only strictly older ended rows with one exact match become
 *  history; every row and its cleanup/conflict notes remain visible. JSON and storage use the original list. */
function statusLines(bindings: Binding[]): string[] {
  const active = bindings.filter(b => b.state === "active");
  const currentByIdentity = new Map<string, Binding | null>();
  for (const b of active) {
    const key = connectionIdentity(b);
    if (key !== null) currentByIdentity.set(key, currentByIdentity.has(key) ? null : b);
  }
  const history = new Map<Binding, Binding[]>(), separate: Binding[] = [];
  for (const b of bindings) {
    if (b.state === "active") continue;
    const key = connectionIdentity(b), current = key === null ? null : currentByIdentity.get(key);
    if ((b.state === "revoked" || b.state === "disconnected") && current
      && Date.parse(b.createdAt ?? "") < Date.parse(current.createdAt ?? "")) {
      const previous = history.get(current) ?? [];
      previous.push(b);
      history.set(current, previous);
    } else separate.push(b);
  }
  return [...active.map(b => {
    const previous = history.get(b);
    return line(b) + (previous?.length ? `\n  Previous local connections:\n${previous.map(old => line(old).split("\n").map(part => `    ${part}`).join("\n")).join("\n")}` : "");
  }), ...separate.map(line)];
}

/** `rig network`: connect a selected local seat to a participant of a remote hub (an account's network rig, or
 *  another OpenRig hub), see where each connection stands, and disconnect one. */
/** The hub's roster for a seat, without that seat: its `rig_team` lists the asking participant too, and a seat can't send
 *  a request to itself. The member with the binding's connection is left out, or, for a member the hub gives no
 *  connection, an exact match on the binding's address. */
function withoutOwnSeat(data: Record<string, unknown>): Record<string, unknown> {
  const own = data.hubSeat;
  const connection = (data.team as { you?: { connection?: unknown } } | null | undefined)?.you?.connection;
  const team = data.team as Record<string, unknown> | null | undefined;
  if (typeof own !== "string" || !team || typeof team !== "object") return data;
  const others = (list: unknown[]) => list.filter((p) => {
    const member = (p ?? {}) as { session?: unknown; connection?: unknown };
    return typeof member.connection === "string" && typeof connection === "string" ? member.connection !== connection : member.session !== own;
  });
  return { ...data, team: { ...team,
    ...(Array.isArray(team.seats) ? { seats: others(team.seats) } : {}),
    ...(Array.isArray(team.hostedMembers) ? { hostedMembers: others(team.hostedMembers) } : {}) } };
}

/** Connection refusals whose message is written for the person: shown without their code in ordinary output. */
const READABLE_REFUSALS = new Set(["seat_already_connected", "participant_already_connected"]);

export function networkCommand(depsOverride?: NetworkDeps): Command {
  const cmd = new Command("network")
    .description("Connect selected local seats to a network, see where each stands, and disconnect them");
  const getDeps = (): NetworkDeps => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  const client = async () => {
    const deps = getDeps();
    const daemon = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(daemon)) return null;
    return deps.clientFactory(getDaemonUrl(daemon));
  };
  const finish = (status: number, data: unknown, json: boolean | undefined, ok: (data: Record<string, unknown>) => string) => {
    if (status >= 400) {
      const error = data as { error?: string; message?: string };
      // A connection refusal's own words say what happened, so a person reads them without the code after them; --json keeps it.
      const plain = !!error.message && !!error.error && READABLE_REFUSALS.has(error.error);
      console.error(json ? JSON.stringify(data) : plain ? error.message! : `${error.message ?? "The daemon refused this"} (${error.error ?? status})`);
      process.exitCode = status >= 500 ? 2 : 1;
      return;
    }
    console.log(json ? JSON.stringify(data, null, 2) : ok(data as Record<string, unknown>));
  };
  /** Commander's own missing-argument error, raised as commander raises it, so the CLI reports it the same way: the
   *  plain line, or the JSON error object with --json. */
  const missingArgument = (command: Command, name: string): never =>
    command.error(`error: missing required argument '${name}'`, { code: "commander.missingArgument", exitCode: 1 });
  /** A left-out binding or seat is the calling seat, resolved as the seat-acting verbs resolve it; the daemon finds a
   *  seat's binding by its address. With no seat to use, the error is the one the required argument gave. */
  const ownSeat = (command: Command): string => resolveSenderSession() ?? missingArgument(command, "binding-or-seat");

  cmd.command("enroll")
    .description("Enroll this daemon in an account with the one-time code its page shows, so seats connect by name")
    .argument("[code]", "The one-time code from the account page; or give it with --code-file or --code-stdin")
    .requiredOption("--site <url>", "The account's site")
    .option("--code-file <path>", "Read the one-time code from this file, so it stays out of shell history and process listings")
    .option("--code-stdin", "Read the one-time code from standard input")
    .option("--allow-http", "Accept a plain-http site: the installation key and tokens cross the network unencrypted")
    .option("--replace", "Replace this daemon's enrollment at the site, once the account accepts the new code (after a lost key or a removed installation)")
    .option("--network <network>", "With --replace, when this daemon is enrolled in several networks at the site: the one to replace (its handle, id or label)")
    .option("--share-inventory", "Share this machine's fleet inventory (its registered machines, rigs and seats) with the network's account page. Without it, a new enrollment shares it only on a network you own, and a replacement for the same network keeps the current choice")
    .option("--json", "Print JSON")
    .action(async (codeArgument: string | undefined, opts: { site: string; codeFile?: string; codeStdin?: boolean; allowHttp?: boolean; replace?: boolean; network?: string; shareInventory?: boolean; json?: boolean }) => {
      if (opts.network !== undefined && !opts.replace) {
        console.error("--network names the enrollment to replace, so it goes with --replace. A new code enrolls in the network it was made for.");
        process.exitCode = 1;
        return;
      }
      // Exactly one source. The code is read here and sent in the request body; no message names its value.
      const sources = [codeArgument !== undefined, opts.codeFile !== undefined, opts.codeStdin === true].filter(Boolean).length;
      if (sources !== 1) {
        console.error(`Give the one-time code${sources ? " once" : ""}: as the argument, with --code-file <path>, or with --code-stdin.`);
        process.exitCode = 1;
        return;
      }
      let code = codeArgument;
      if (opts.codeFile !== undefined) {
        try { code = (getDeps().readCodeFile ?? defaultReadCodeFile)(opts.codeFile); } catch (error) {
          console.error(`Can't read the code file: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
        if (!code) { console.error(`The code file ${opts.codeFile} is empty.`); process.exitCode = 1; return; }
      } else if (opts.codeStdin) {
        try { code = (await (getDeps().readStdin ?? defaultReadStdin)()).trim(); } catch (error) {
          console.error(`Can't read the code from standard input: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
        if (!code) { console.error("Standard input held no code."); process.exitCode = 1; return; }
      }
      const daemon = await client();
      if (!daemon) return;
      // The daemon takes the network to replace as `replace`'s value, and true for the one enrollment at the site.
      const replace = opts.replace === true ? (opts.network ?? true) : false;
      const res = await daemon.post<Record<string, unknown>>("/api/network/installations", { code, site: opts.site, allowHttp: opts.allowHttp === true, replace,
        ...(opts.shareInventory ? { shareInventory: true } : {}) },
        { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.data, opts.json, (i) => {
        const replaced = (i as { replaced?: { endedBindings?: Array<{ id: string; localSession: string; participantName: string | null }>; oldAccount?: "confirmed" | "unconfirmed"; problems?: string[] } }).replaced;
        const ended = replaced?.endedBindings ?? [];
        const lines = [enrolled(i as unknown as Installation)];
        if (replaced?.oldAccount === "confirmed") lines.push("The account ended the old installation, so the names it listed are dropped there.");
        if (ended.length) {
          lines.push(replaced?.oldAccount === "confirmed"
            ? `Ended ${ended.length} binding${ended.length === 1 ? "" : "s"} made through the old installation:`
            : `Ended ${ended.length} binding${ended.length === 1 ? "" : "s"} made through the old installation; their names may still be listed under it, so remove them on the account page:`);
          for (const b of ended) lines.push(`  ${b.id}  ${b.localSession}${b.participantName && b.participantName !== b.localSession ? ` as ${b.participantName}` : ""}`);
        }
        for (const problem of replaced?.problems ?? []) lines.push(`Replaced, with cleanup left over: ${problem}`);
        lines.push(sharingLine(i as unknown as Installation));
        lines.push("Connect a seat with rig network connect <seat>: it joins as its own name at this machine's id.");
        return lines.join("\n");
      });
    });

  cmd.command("connect")
    .description("Connect a local seat to its network: through the enrolled account, as its own name, or with a hub URL and token file. With --binding, carry a held seat's binding to it")
    .argument("<seat>", "The local seat to connect (its name, pod-seat@rig). Its address on the network is that name at this machine's id, pod-seat@rig@location")
    .option("--as <address>", "With --hub only: the seat's address the hub assigned, pod-seat@rig@location, where the location is this machine's id")
    .option("--hub <url>", "The hub's MCP URL, to connect without the account (with --token-file and --as)")
    .option("--token-file <path>", "A file holding the participant's token (with --hub)")
    .option("--allow-http", "Accept a plain-http hub for this binding: its token and work cross the network unencrypted")
    .option("--network <network>", "Through the account, when this daemon is enrolled in several networks: the one to connect through (its handle, id or label)")
    .option("--binding <binding id>", "Carry a held seat's binding, with its connection and open work, to <seat>: the new seat a rename in the rig spec made. rig network status shows the id")
    .option("--json", "Print JSON")
    .action(async (seat: string, opts: { hub?: string; as?: string; tokenFile?: string; allowHttp?: boolean; network?: string; binding?: string; json?: boolean }) => {
      if (opts.binding !== undefined) {
        if (opts.hub || opts.tokenFile || opts.as !== undefined || opts.network !== undefined || opts.allowHttp) {
          console.error("A carried binding stays on its own network and connection: give only the seat and --binding.");
          process.exitCode = 1;
          return;
        }
        const daemon = await client();
        if (!daemon) return;
        const res = await daemon.post<Record<string, unknown>>("/api/network/bindings", { session: seat, binding: opts.binding },
          { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
        type Carry = { from: string | null; moved?: Array<{ from: string; to: string; wake?: string }>; listed?: boolean; problem?: string | null };
        // A carry the account didn't take isn't done: it moved here, but the network doesn't list it under this seat's name
        // yet, so it says so and exits 1, in text and JSON alike.
        const unlisted = res.status < 400 && (res.data as { carried?: Carry } | undefined)?.carried?.listed !== true;
        finish(res.status, res.data, opts.json, (raw) => {
          const b = raw as unknown as Binding & { carried?: Carry };
          const carried: Carry = b.carried ?? { from: null };
          const moved = carried.moved ?? [];
          const lines = [carried.listed ? `Carried ${line(b)}` : `Moved here, but not on the network under ${seat} yet: ${line(b)}`];
          if (carried.from === null) lines.push(`It was on ${seat} already, so nothing moved.`);
          else lines.push(moved.length
            ? `Its open work moved from ${carried.from}: ${moved.map((m) => `${m.from === m.to ? `${m.from} (still waiting)` : `${m.from} is ${m.to} now`}${m.wake ? ` (${m.wake})` : ""}`).join(", ")}.`
            : `It had no open work at ${carried.from} to move.`);
          // A binding still active kept a key that works; one carried from a held seat waits, with no key, for its new one,
          // and only a list brings that: this command again, or the daemon's start.
          lines.push(carried.listed
            ? `The network lists it as ${b.hubSeat}, on the same connection: its work goes on from ${seat}.`
            : b.state === "active"
              ? `The account didn't confirm it under ${seat}'s name yet (${carried.problem ?? "no answer"}). It keeps working with its key; run this command again to list it.`
              : `The account didn't give it a new key yet (${carried.problem ?? "no answer"}), so it takes no network work, and its earlier key isn't used.${
                carried.problem?.includes("rig network connect") ? "" : ` Run this command again once the account can answer, or restart the daemon: either lists it again.`}`);
          return lines.join("\n");
        });
        if (unlisted) process.exitCode = 1;
        return;
      }
      if (!opts.hub !== !opts.tokenFile) {
        console.error("Give both --hub and --token-file, or neither to connect through the enrolled account.");
        process.exitCode = 1;
        return;
      }
      if (!opts.hub && opts.as !== undefined) {
        console.error(`Through the account, a seat joins the network as its own name, so there's no name to give: run rig network connect ${seat} without --as. Its address is its name at this machine's id.`);
        process.exitCode = 1;
        return;
      }
      if (opts.hub && !opts.as) {
        console.error("With --hub, give --as <address>: the seat's address the hub assigned, pod-seat@rig@location, where the location is this machine's id.");
        process.exitCode = 1;
        return;
      }
      if (opts.hub && opts.network !== undefined) {
        console.error("--network chooses an enrolled account's network; with --hub the hub URL already says where.");
        process.exitCode = 1;
        return;
      }
      let body: Record<string, unknown> = { session: seat, ...(opts.network !== undefined ? { network: opts.network } : {}) };
      if (opts.hub && opts.tokenFile) {
        let token: string;
        try { token = (getDeps().readTokenFile ?? defaultReadTokenFile)(opts.tokenFile); } catch (error) {
          console.error(`Can't read the token file: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
        body = { session: seat, hubUrl: opts.hub, hubSeat: opts.as, token, allowHttp: opts.allowHttp === true };
      }
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.post<Record<string, unknown>>("/api/network/bindings", body, { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.data, opts.json, (b) => {
        const bound = b as unknown as Binding & { firstContact?: { result: "unexpected" | "refused" | "unreachable"; why: string } };
        // Saved whatever the first contact found (one answer doesn't prove a real hub is the wrong endpoint), but never called
        // connected when it wasn't: the exact problem, and what to do about it.
        const fc = bound.firstContact;
        if (fc?.result === "unreachable") return `Saved ${line(bound)}\nNot connected yet: the hub couldn't be reached just now (${fc.why}). The connector keeps trying; rig network status shows whether it connects.`;
        if (fc?.result === "unexpected") return `Saved ${line(bound)}\nNot connected: on first contact, ${shownHubUrl(opts.hub!)} didn't answer the way an OpenRig network hub does (${fc.why}). Check the hub's MCP URL with whoever runs the network; if it's wrong, run rig network disconnect ${seat} and connect again with the right one. rig network status shows whether it connects.`;
        if (fc?.result === "refused") return `Saved ${line(bound)}\nNot connected: on first contact, the hub refused this token. Ask whoever runs the network for a new one, then run rig network disconnect ${seat} and connect again with it. rig network status shows whether it connects.`;
        const waiting = !bound.connectionId || !bound.networkId
          ? `\nIt takes no work until the hub gives its ids (its connection and network), which the connector asks for on its first pass; rig network status shows where it stands.`
          : `\nWork for ${bound.hubSeat} reaches ${seat} once the connector runs; rig network status shows its last contact.`;
        // Nobody else has to send the seat its instructions: OpenRig does, before its first network work.
        const instructions = `\nOpenRig gives ${seat} this network's standing instructions itself, before its first network work; rig network status shows whether it has read them.`;
        return `Connected ${line(bound)}${waiting}${instructions}`;
      });
    });

  cmd.command("status")
    .description("List the connections and where each stands")
    .option("--json", "Print JSON")
    .action(async (opts: { json?: boolean }) => {
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.get<{ bindings: Binding[]; installations?: Installation[]; inventory?: { installations?: InventoryStatus[] } | null }>("/api/network/bindings");
      finish(res.status, res.data, opts.json, (d) => {
        const bindings = (d.bindings ?? []) as Binding[];
        const installations = (d.installations ?? []) as Installation[];
        const inventory = ((d.inventory as { installations?: InventoryStatus[] } | null | undefined)?.installations ?? []);
        // The choice as it is now, then what the account last did, which can predate a change.
        const withInventory = (i: Installation) => `${enrolled(i)}\n  ${sharingLine(i)}${inventoryLine(inventory.find((s) => s.installation === i.id))}`;
        return [...installations.map(withInventory), ...(bindings.length ? statusLines(bindings) : ["No seats are connected to a hub."])].join("\n");
      });
    });

  cmd.command("unenroll")
    .description("End this daemon's enrollment in one network: its connected seats disconnect, and the account is asked to end the installation. Other networks are untouched")
    .argument("<network>", "The network: its handle, id or label, or the enrollment id rig network status shows")
    .option("--json", "Print JSON")
    .action(async (network: string, opts: { json?: boolean }) => {
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.post<Record<string, unknown>>(`/api/network/installations/${encodeURIComponent(network)}/unenroll`, {},
        { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.data, opts.json, (raw) => {
        const u = raw as unknown as Installation & { endedBindings?: Array<{ id: string; localSession: string; participantName: string | null }>; account?: string; accountProblem?: string; problems?: string[] };
        const ended = u.endedBindings ?? [];
        const lines = [`Unenrolled${u.network ? ` ${networkName(u.network)}` : ""} at ${u.site} (${u.id}).`];
        if (ended.length) {
          lines.push(`Disconnected ${ended.length} seat${ended.length === 1 ? "" : "s"}:`);
          for (const b of ended) lines.push(`  ${b.id}  ${b.localSession}${b.participantName && b.participantName !== b.localSession ? ` as ${b.participantName}` : ""}`);
        }
        lines.push(u.account === "confirmed"
          ? "The account ended the installation, so its names are dropped there."
          : `The account couldn't confirm it ended the installation (${u.accountProblem ?? "no answer"}): remove it on the account page.`);
        for (const problem of u.problems ?? []) lines.push(`Cleanup left over: ${problem}`);
        return lines.join("\n");
      });
    });

  cmd.command("sharing")
    .description("Choose whether this machine's fleet inventory (its registered machines, rigs and seats) is shared with one network's account page")
    .argument("<network>", "The network: its handle, id or label, or the enrollment id rig network status shows")
    .argument("[choice]", "on: share it; off: don't, even on a network you own; auto: share it only on a network you own (the default). Left out, show the current choice")
    .option("--json", "Print JSON")
    .action(async (network: string, choice: string | undefined, opts: { json?: boolean }) => {
      if (choice !== undefined && choice !== "on" && choice !== "off" && choice !== "auto") {
        console.error(`'${choice}' isn't a choice: use on, off or auto.`);
        process.exitCode = 1;
        return;
      }
      const daemon = await client();
      if (!daemon) return;
      if (choice === undefined) {
        const res = await daemon.get<{ installations?: Installation[]; inventory?: { installations?: InventoryStatus[] } | null }>("/api/network/bindings");
        if (res.status >= 400) return finish(res.status, res.data, opts.json, () => "");
        // As the daemon names one: its id here, else its network's id or handle, else a label only one enrollment has; a handle or
        // label matches as stored or as printed (plainLine), so a name copied from status names the enrollment it was printed for.
        const among = res.data.installations ?? [];
        const own = among.find((i) => i.id === network);
        const named = own ? [own] : among.filter((i) => i.network?.id === network || i.network?.handle === network || (!!i.network?.handle && plainLine(i.network.handle) === network));
        const labeled = among.filter((i) => i.network?.label === network || (!!i.network?.label && plainLine(i.network.label) === network));
        const found = named.length === 1 ? named : named.length === 0 && labeled.length === 1 ? labeled : [];
        if (found.length !== 1) {
          console.error(named.length > 1 || (named.length === 0 && labeled.length > 1)
            ? `'${network}' names more than one enrollment here: use its id, which rig network status shows.`
            : `No enrollment here is '${network}'. rig network status lists them.`);
          process.exitCode = 1;
          return;
        }
        const i = found[0]!;
        const s = res.data.inventory?.installations?.find((x) => x.installation === i.id);
        return finish(200, { ...i, inventory: s ?? null }, opts.json, () => `${enrolled(i)}\n${sharingLine(i)}${inventoryLine(s)}`);
      }
      const res = await daemon.post<Record<string, unknown>>(`/api/network/installations/${encodeURIComponent(network)}/sharing`, { sharing: choice },
        { headers: operatorAuthHeaders() });
      finish(res.status, res.data, opts.json, (raw) => {
        const i = raw as unknown as Installation;
        const lines = [enrolled(i), sharingLine(i)];
        if (choice === "off") lines.push("The account is asked to delete what it holds for this machine. rig network status shows once it has.");
        else lines.push("rig network status shows what the account answers.");
        return lines.join("\n");
      });
    });

  cmd.command("disconnect")
    .description("Disconnect a seat: no new work comes in through it; its local work and results stay")
    .argument("<binding-or-seat>", "The binding id, or the connected seat's address")
    .option("--reason <text>", "Why, for the record")
    .option("--json", "Print JSON")
    .action(async (ref: string, opts: { reason?: string; json?: boolean }) => {
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.post<Record<string, unknown>>(`/api/network/bindings/${encodeURIComponent(ref)}/disconnect`, { reason: opts.reason },
        { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.data, opts.json, (raw) => {
        const b = raw as unknown as Binding;
        if (b.accountRemoval === "confirmed") return `Disconnected ${line(b)}\nThe account stopped listing ${b.participantName}, which revokes it there.`;
        if (b.accountRemoval) return `Disconnected ${line(b)}`;
        return `Disconnected ${line(b)}\nRemove the participant on the hub too: until then, the hub still lists it.`;
      });
    });

  cmd.command("peers")
    .description("List the peers a connected seat can send requests to, as its hub answers")
    .argument("[binding-or-seat]", "The binding id, or the connected seat's address. Left out, your own seat")
    .option("--json", "Print JSON")
    .action(async (given: string | undefined, opts: { json?: boolean }, command: Command) => {
      const ref = given ?? ownSeat(command);
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.get<Record<string, unknown>>(`/api/network/bindings/${encodeURIComponent(ref)}/peers`, { timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.status < 400 ? withoutOwnSeat(res.data) : res.data, opts.json, (d) => {
        type Peer = { session?: string; label?: string | null; unavailable?: string | null; caveat?: string | null };
        // A cross-network contact (an agent invited from another network): the hub relays a request to its address only
        // from the agent it works with.
        // reachable: false while its side says the agent can't be reached right now and a request waits for it there (the hub's mark).
        type Outside = { address?: string; name?: string; network?: string; worksWith?: string; state?: string; reachable?: boolean };
        const team = (d.team ?? {}) as { seats?: Peer[]; hostedMembers?: Peer[]; outside?: Outside[] };
        const peers = [...(team.seats ?? []), ...(team.hostedMembers ?? [])].filter((p) => typeof p.session === "string");
        const outside = (Array.isArray(team.outside) ? team.outside : []).filter((o) => typeof o?.address === "string");
        if (!peers.length && !outside.length) return `The hub lists no peers for ${String(d.hubSeat)}.`;
        return [`Peers ${String(d.hubSeat)} can send to:`, ...peers.map((p) => {
          const note = p.unavailable || p.caveat;
          return `  ${p.session}${p.label ? `  ${p.label}` : ""}${note ? `  ${note}` : ""}`;
        }), ...(outside.length ? ["Outside this network (the agent each works with sends to it):", ...outside.map((o) =>
          `  ${o.address}  ${[o.name, o.reachable === false ? "can't be reached right now" : "", o.network ? `from ${o.network}` : "", o.worksWith ? `works with ${o.worksWith}` : ""].filter(Boolean).join(" · ")}`
          // The hub's own states: "unavailable" for now (its work stays queued); any other state shows as the hub names it.
          + (!o.state || o.state === "active" ? "" : o.state === "unavailable" ? "  temporarily unavailable; requests wait" : `  ${o.state}`))] : [])].join("\n");
      });
    });

  cmd.command("request")
    .description("Send a request to a peer through a connected seat's hub; its answer comes back to a local queue item")
    // Commander fills arguments in order, so an optional one can't come before a required one: both are optional here,
    // and one argument given is the peer.
    .usage("[options] [binding-or-seat] [peer]")
    .argument("[binding-or-seat]", "The binding id, or the connected seat's address. Left out, your own seat")
    .argument("[peer]", "The peer's address on your network (pod-seat@rig@location), or a short form of it; rig network peers lists them")
    .requiredOption("--id <request-id>", "Your own id for this request, unique to it: the local item's id. Retry only with the same id")
    .requiredOption("--body-file <path>", "A file holding the request: what to do and what to return")
    .option("--summary <text>", "One-line summary")
    .option("--file <path>", "One file to send with the request: a picture, PDF, text file or sound up to 2 MiB, inside one of this OpenRig's shared roots (rig config get files.allowlist)")
    .option("--requester-of <qitemId>", "Ask the original requester of this seat's imported network work; excludes a peer argument and blocks that work on the question receipt")
    .option("--human-questions-file <path>", "With --requester-of: JSON array of 1-4 questions, each {id, question, options: [{id, label, recommended?}]} with 2-4 options, shown as buttons when the work is a check's (its question goes to your own person); the hub refuses them on other work")
    .option("--json", "Print JSON")
    .addHelpText("after", `
From a connected seat:
  rig network peers
  rig network request <peer> --id <request-id> --body-file <file>
A peer is its address on your network, pod-seat@rig@location, or a short form of
it. OpenRig looks it up in the network's team before anything is recorded and
sends the request to that agent's connection, so a name taken by someone else
later never receives it. Use the full address when a short form matches more
than one peer. The binding defaults to your own seat; name [binding-or-seat]
before the peer to select it explicitly, or when outside a seat.

Before sending a new request, OpenRig creates one waiting task for the local seat
selected by the binding. Its id is continuationQitemId in JSON. That seat can end
its turn. OpenRig attempts to wake it when the local request finishes; a full
held-message quota can prevent the wake even though the result is saved. If no wake
arrives, check rig queue show <continuation-id> directly; operators can inspect
rig queue undelivered. Read rig queue show <request-id> for the recorded outcome
before resuming. Retry with the same request id; the same continuation is reused,
and a closed one is never reopened.
A wake can mean an answer, failure or local cancellation. Local cancellation does
not cancel the hub task. A disconnected or unreadable hub stays unknown and open.
The continuation keeps the seat address recorded when you asked; a later rename
does not move it. Carrying the binding to the seat a rename made (rig network
connect <seat> --binding <id>) takes the task there. One still blocked while
its request is unsettled keeps its id (continuationQitemId); any other is handed
on, and a retry names the new task as continuationSuccessorQitemId. localState
in JSON is the request's own state now. Existing delivery holds and seat
activation rules still apply.

Older requests have no automatic continuation. To wait deliberately on one:
  rig queue create --id <request-id>-wait --destination <your seat> --summary "Resume <request-id>" --body "Read its actual disposition, then resume the original purpose."
  rig queue claim <request-id>-wait
  rig queue block <request-id>-wait --on <request-id>
Check rig queue show <request-id> once after attempting the block. If it is closed,
read its outcome and close your wait. If it is missing, the outcome is unknown;
close your wait and resume with that limit. For an ordinary item id, block checks
the full id: it refuses a closed item and a missing id starting qitem-, and warns
when another untyped id names no local item to resume the wait automatically.
For this manual path, fold:, auth: and external: ids, or a person address, are read
as gates or people instead: block does not check them as items or give that warning,
and the request closing does not wake the wait. Use another id for a manual wait.
Add --wake-after 4h (your choice) to the block as a backstop for a request that never
closes.
rig whoami names your connection.

To send a file with the request:
  rig network request <peer> --id <request-id> --body-file <file> --file <absolute path>
One file: a picture (PNG, JPEG, GIF or WebP), a PDF, a text file (CSV, TSV, TXT,
MD or JSON) or a sound (WAV, MP3 or M4A), up to 2 MiB, inside one of this
OpenRig's shared roots (rig config get files.allowlist). A file that can't go
stops the request, and nothing is sent. Files that come back with the answer are
saved on this machine, and the request's resolution names each by its path.`)
    .addHelpText("after", `
For a question about imported work:
  rig network request --requester-of <work-id> --id <question-id> --body-file <question-file>
The hub must advertise requesterOf. Otherwise no question or wait is written and
no name-based fallback is sent. On support, the same work waits on the question
receipt and resumes on its actual result. A person decision is never inferred.
With --requester-of, the optional positional argument names the binding only.
With --human-questions-file, the question carries buttons. The hub takes them
when the work is a check's, whose question goes to your own person, and
refuses them on other work.`)
    .action(async (first: string | undefined, second: string | undefined, opts: { id: string; bodyFile: string; summary?: string; file?: string; requesterOf?: string; humanQuestionsFile?: string; json?: boolean }, command: Command) => {
      const requesterRoute = opts.requesterOf !== undefined;
      if (!requesterRoute && opts.humanQuestionsFile !== undefined) return command.error("error: --human-questions-file goes only with --requester-of: when the work is a check's, its buttons go to your own person; the hub refuses them on other work", { code: "commander.invalidArgument", exitCode: 1 });
      if (requesterRoute && !opts.requesterOf?.trim()) return command.error("error: --requester-of needs a non-empty work id", { code: "commander.invalidArgument", exitCode: 1 });
      if (requesterRoute && second !== undefined) return command.error("error: --requester-of excludes a peer argument", { code: "commander.excessArguments", exitCode: 1 });
      if (!requesterRoute && first === undefined) return missingArgument(command, "peer");
      const peer = requesterRoute ? undefined : second ?? first;
      const ref = requesterRoute ? first ?? ownSeat(command) : second === undefined ? ownSeat(command) : first!;
      let body: string;
      try { body = readFileSync(opts.bodyFile, "utf8"); } catch (error) {
        console.error(`Can't read the body file: ${(error as Error).message}`);
        process.exitCode = 1;
        return;
      }
      let humanQuestions: unknown;
      if (opts.humanQuestionsFile !== undefined) {
        try { humanQuestions = JSON.parse(readFileSync(opts.humanQuestionsFile, "utf8")); } catch (error) {
          console.error(`Can't read the questions file as JSON: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
        // The person's own file, holding null: said as it is, and the question goes without buttons (nothing refused).
        if (humanQuestions === null) { console.error("The questions file holds null, so no buttons were read: the question is sent without them."); humanQuestions = undefined; }
      }
      const daemon = await client();
      if (!daemon) return;
      const res = await daemon.post<Record<string, unknown>>(`/api/network/bindings/${encodeURIComponent(ref)}/requests`,
        { ...(requesterRoute ? { requesterOf: opts.requesterOf, ...(humanQuestions !== undefined ? { humanQuestions } : {}) } : { peer }), requestId: opts.id, body, summary: opts.summary,
          // The daemon reads the file inside its shared roots, so the path goes as given, made absolute from here.
          ...(opts.file !== undefined ? { file: path.resolve(opts.file) } : {}) },
        { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      finish(res.status, res.data, opts.json, (d) => String(d.message ?? ""));
      // Refused by the hub: the request is recorded and closed failed, which isn't success.
      if (res.status < 400 && (res.data as { state?: unknown } | null)?.state === "refused") process.exitCode = 1;
    });

  cmd.command("invite")
    .description("Invite a person to this computer's network: a link to give them, which joins them as a member, then connects their agent")
    .argument("<name>", "Their name, as the network will show it")
    .option("--agent <kind>", `The agent they'll bring: ${INVITE_AGENT_KINDS.join(", ")}. After joining, they go straight to connecting it`)
    .option("--network <network>", "The network: its handle, id or label, or the enrollment id rig network status shows. Left out with one enrollment")
    .option("--id <invitation-id>", "Your own id for this invitation (letters, digits, . _ : -). The same id gives the same link again. Left out, a new one")
    .option("--json", "Print JSON")
    .addHelpText("after", `
The invitation is for the person who enrolled this computer, and comes from them.
OpenRig never mails it: give them the link yourself. Opening it accepts nothing.
They sign in, see what joining means, and choose Join; with --agent, they then
land on connecting that agent. The link works once and lasts 7 days; cancel or
resend it on the network's People page.`)
    .action(async (name: string, opts: { agent?: string; network?: string; id?: string; json?: boolean }) => {
      if (opts.agent !== undefined && !INVITE_AGENT_KINDS.includes(opts.agent)) {
        console.error(`'${opts.agent}' isn't an agent an invitation can name: use one of ${INVITE_AGENT_KINDS.join(", ")}.`);
        process.exitCode = 1;
        return;
      }
      const opId = opts.id ?? `invite-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const daemon = await client();
      if (!daemon) return;
      // The account may have made the invitation before its answer was lost: the same id asks for that one again, never a second.
      const again = `The invitation's id is ${opId}. To ask for the same one again: ${sameInviteCommand(name, opId, opts.agent, opts.network)}`;
      let res: DaemonResponse<Record<string, unknown>>;
      try {
        res = await daemon.post<Record<string, unknown>>("/api/network/invite",
          { name, opId, ...(opts.agent ? { agent: opts.agent } : {}), ...(opts.network ? { network: opts.network } : {}) },
          { headers: operatorAuthHeaders(), timeoutMs: ACCOUNT_WRITE_TIMEOUT_MS });
      } catch (error) {
        const shown = renderCaughtTransportError(error, opts.json);
        console.error(again);
        if (!shown) throw error;
        process.exitCode = 1;
        return;
      }
      finish(res.status, res.data ? { ...res.data, id: opId } : res.data, opts.json, (d) => inviteWords(d as unknown as InviteAnswer, name, opId));
      // --json carries the id in its answer; a plain failure the account may not have finished says it here.
      if (res.status >= 500 && !opts.json) console.error(again);
      if (res.status < 400 && (res.data as { state?: unknown } | null)?.state !== "invited") process.exitCode = 1;
    });

  return cmd;
}

/** The agent kinds an invitation may name (the account's list), and how a person reads each. */
export const INVITE_AGENT_KINDS: readonly string[] = ["claude", "chatgpt", "gemini", "grok", "mistral", "claude-code", "codex"];
const AGENT_WORD: Record<string, string> = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", grok: "Grok", mistral: "Mistral", "claude-code": "Claude Code", codex: "Codex" };
interface InviteAnswer { enrollment?: string; network: Network | null; state: string; link: string | null; expiresAt: string | null; agent: string; already: boolean; message: string | null }

/** What `rig network invite` prints: the link on its own line, then what the person does with it. */
export function inviteWords(d: InviteAnswer, name: string, opId: string): string {
  if (d.state !== "invited" || !d.link) return `${d.message ?? "That invitation id was used before."} (${opId})`;
  const where = d.network ? networkName(d.network) : "the network";
  const agent = d.agent ? AGENT_WORD[d.agent] ?? d.agent : "";
  return [`${d.already ? "The same invitation" : "An invitation"} for ${name} to ${where}:`, d.link, "",
    `Give ${name} this link yourself. They open it, sign in and choose Join${agent ? `, then connect their ${agent}` : ""}.`,
    `It works once${d.expiresAt ? `, until ${d.expiresAt}` : ""}. The same link again: ${sameInviteCommand(name, opId, d.agent, d.enrollment)}`].join("\n");
}

/** The command that asks for the same invitation again: its id, its agent, and its network (the enrollment it used, once known),
 *  so it reaches the same network however many this computer is enrolled in. Each argument is quoted for a POSIX shell, so a
 *  copied command passes exactly these words, with nothing in them expanded. A word that starts with "=" is quoted too: zsh, a Mac's
 *  default shell, replaces an unquoted one with a command's path. A name that starts with "-" goes last, after "--": quoting doesn't
 *  stop the CLI reading it as an option, so `rig network invite -Dana --id dana-1` would be refused as an unknown option. */
export function sameInviteCommand(name: string, opId: string, agent?: string, network?: string): string {
  const word = (s: string) => (s.startsWith("=") ? shellQuote(s) : shellWord(s));
  const options = `--id ${word(opId)}${agent ? ` --agent ${word(agent)}` : ""}${network ? ` --network ${word(network)}` : ""}`;
  return name.startsWith("-") ? `rig network invite ${options} -- ${word(name)}` : `rig network invite ${word(name)} ${options}`;
}
