import { hasIssuedAddressShape, isIssuedConversationAddress } from "@openrig/daemon/issued-conversation-address";
import { openLocalDbReadonly } from "../local-db.js";
import { isHumanSeatSessionRef } from "../session-name.js";
import { Command } from "commander";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient, DaemonConnectionError, terminalAuthHeaders } from "../client.js";
import { getDaemonStatus, getDaemonUrl, fetchSelfHostId, resolveOriginSelfHostId } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, hostDisplayTarget, type HttpHostEntry } from "../host-registry.js";
import { runCrossHostCommand, SEND_FROM_ANOTHER_HOST_ENV, type RunCrossHostCommandOpts } from "../cross-host-executor.js";
import { emitCrossHostError, emitCrossHostFailure, emitRemoteHttpFailure } from "../cross-host-cli-helpers.js";
import { loadCrossHostNetworkView, resolveCrossHostTarget } from "../cross-host-target.js";
import { requestMayHaveArrived, runRemoteHttpOp } from "../remote-host-ops.js";
import { readMessageFile, TEXT_FILE_HELP } from "../prose-input.js";
import { readOpenRigUrl } from "../openrig-compat.js";
import { resolveSenderSession, SENDER_FALLBACK } from "../sender-identity.js";
import { COMPOSER_PROMPT_CLASS } from "@openrig/daemon/composer-prompts";
import { resolveContextRef, walkSizedWarning } from "../context-resolve.js";

// The reply follows the guarded paste/Enter (and optional verification), not acceptance of the request.
// Successful sends can exceed the ordinary client's 5 s read budget. Keep a finite response wait on both
// local and remote paths; a longer send or lost response remains unconfirmed and is never retried here.
const SEND_RESPONSE_TIMEOUT_MS = 60_000;
const UNCONFIRMED_SEND_GUIDANCE = "A busy agent may hold delivered input off-screen, so absence from a pane capture does not prove non-delivery. " +
  "Wait for recipient acknowledgment or reconcile with the recipient before resending; another send or queue item risks duplicate work.";

/** The shared composer glyph set (Claude `❯`, Codex `›`, Codex 0.153 `»`) from the daemon's
 * composer-prompts surface, so the CLI staged check can never disagree with the daemon guard. */
const PROMPT_LINE_PATTERN = new RegExp(`^\\s*[${COMPOSER_PROMPT_CLASS}]`);

/**
 * Wrap a `rig send` body with an email-style envelope so the recipient
 * pane has both the sender's identity and a copy-pasteable reply hint.
 * Cross-host sends do NOT wrap locally: the remote rig wraps when it
 * runs the same command, and double-wrapping would nest envelopes.
 *
 * V0.3.1 slice 23 parity contract: `packages/daemon/src/lib/pane-envelope.ts`
 * exports `wrapPaneEnvelope` with BYTE-IDENTICAL output for the same inputs.
 * P18 (deletion atom) REVERSES A1: an env-less `rig send`/`broadcast` no longer
 * refuses at the seat boundary — it DELIVERS carrying the honest `<unknown sender>`
 * fallback (the daemon half delivers-and-labels the header-absent write, so the
 * marker reaches the pane instead of a downstream 401). So this twin RE-GAINS the
 * fallback branch and is byte-identical with wrapPaneEnvelope across the FULL input
 * domain again (resolved AND undefined). The implementations live in separate
 * packages because cli + daemon don't cross-import today. If you update this
 * function, update wrapPaneEnvelope in lockstep.
 */
/** Send/broadcast header envelope metadata (ruling 03c35295) — the BYTE-IDENTICAL twin of the daemon's
 *  pane-envelope EnvelopeMeta. Envelope = machine truth; rendered header = projection. */
export interface EnvelopeScope {
  kind: "dm" | "multi" | "rig-broadcast" | "topology";
  recipients?: string[];
  rig?: string;
  seats?: number;
}
export interface EnvelopeMeta {
  /** Display-only hub attribution. The From line still names the recorded local sender. */
  networkRequester?: string;
  /** ISO-8601, stamped ONCE at transport send-time; render READS it, never re-derives. */
  stampISO?: string;
  scope?: EnvelopeScope;
  /** GHOST-STAGE (g): the SENDER's atom-B occupant generation-uuid, stamped ONCE at transport.
   *  ABSENT ⇒ UNKNOWN → the render OMITS the suffix (never forges). Twin of pane-envelope's field. */
  genUuid?: string;
  /** Twin of pane-envelope's field: the row a person's (@external) message delivers, named in the
   *  reply hint with --reply-to so the answer joins its Slack thread. ABSENT ⇒ the plain hint. */
  replyToQitem?: string;
  /** Twin of pane-envelope's field (#2895 (a)): false ⇒ the reply line names no `rig send`. ABSENT or true ⇒ today's hint. */
  senderReachable?: boolean;
  /** Twin of pane-envelope's field (#3268): false ⇒ an @external sender the queue would refuse gets no reply command. */
  senderRegistered?: boolean;
  /** True when the existing issued-return-route lookup records this sender as a person's conversation.
   *  Absent means unknown: keep the existing reply line rather than infer from the address's spelling. */
  senderIssuedConversation?: boolean;
  /** Twin of pane-envelope's field: for a sender with no session, the default person's address or "none-registered".
   *  ABSENT ⇒ unknown, and the line only points to the list. */
  personDiscovery?: PersonDiscovery;
  /** Twin of pane-envelope's field: a plain-shell send (no sender) names this machine's default person (`<id>@external`) as its
   *  default return route in the reply line. Never the sender: From keeps the unknown marker. Ignored with a sender. */
  defaultReturnRoute?: string;
  /** Twin of pane-envelope's field: a plain-shell send with no default return route, and why (the receiving daemon's own
   *  reason, or why its lookup failed). The reply line says so and how one is chosen. Ignored with a sender or a route. */
  noReturnRoute?: string;
}

export type PersonDiscovery = { defaultAddress: string } | "none-registered";

/** A plain-shell send's default return route: the default person of the daemon this send goes to, from its participants
 *  projection (the chosen default, else the only registered person), or why there is none. It's never read from this
 *  shell's own OpenRig home, which can belong to another daemon (OPENRIG_URL), and a lookup that fails attaches no route. */
export async function receivingDefaultPerson(client: DaemonClient): Promise<{ address: string } | { reason: string }> {
  try {
    const res = await client.get<{ participants?: Array<{ id?: string; address?: string; kind?: string }>;
      default?: { id?: string | null; reason?: string | null }; message?: string }>("/api/gateway/participants",
      { timeoutMs: 5_000, suppressRetryLog: true, suppressOriginWarning: true });
    if (res.status !== 200) return { reason: `the receiving daemon's person lookup failed (${res.data?.message ?? `HTTP ${res.status}`})` };
    const id = res.data?.default?.id;
    if (!id) return { reason: res.data?.default?.reason || "no default person" };
    const person = res.data.participants?.find((entry) => entry.id === id && entry.kind === "person");
    return person?.address ? { address: person.address } : { reason: "the default person has no address in the receiving daemon's list" };
  } catch (error) {
    return { reason: `the receiving daemon's person lookup failed (${(error as Error).message})` };
  }
}

/** Twin of pane-envelope's noReturnRouteLine (byte-identity contract): a plain-shell send with no default return route. */
export function noReturnRouteLine(reason: string): string {
  return `↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: ${reason.replace(/\s+/g, " ").trim().replace(/\.$/, "")}. `
    + "rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
}

/** Twin of pane-envelope's noSessionReplyLine (byte-identity contract). */
export function noSessionReplyLine(senderLabel: string, discovery?: PersonDiscovery): string {
  const head = `↩ No reply by rig send: ${senderLabel} has no session.`;
  if (discovery === "none-registered") {
    return `${head} If a person sent it, rig gateway human list --json shows nobody registered here yet, so there's no reply route. `
      + `Registering a person is the operator's setup step (rig gateway human add <id> --display-name "<name>" --delivery-class <A|B|C|D> --default), not a way to reach ${senderLabel}.`;
  }
  if (discovery) {
    return `${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses; `
      + `the default person is ${discovery.defaultAddress}, which finds a recipient but doesn't prove ${senderLabel} is them).`;
  }
  return `${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`;
}

/** The To-line projection + anti-storm scale (header-alone distinguishability). */
export function renderToLine(recipient: string, scope?: EnvelopeScope): string {
  if (!scope || scope.kind === "dm") return `To: ${recipient}`;
  if (scope.kind === "multi") return `To: ${(scope.recipients ?? [recipient]).join(", ")}`;
  if (scope.kind === "rig-broadcast") return `To: broadcast to ${scope.rig} (${scope.seats} seats)`;
  return "To: broadcast to topology";
}

/** Short glanceable stamp MM-DD HH:MMZ from the transport ISO. */
export function renderShortStamp(stampISO: string): string {
  return `${stampISO.slice(5, 7)}-${stampISO.slice(8, 10)} ${stampISO.slice(11, 16)}Z`;
}

/** The address OpenRig records an answer typed at this machine under (the daemon's UNATTRIBUTED_ACTOR). It names nobody,
 *  and a row there asks no one (it waits on Steering and in the Feed, and OpenRig reports it as undeliverable), so a reply hint never points at it. */
const UNATTRIBUTED_PERSON = "human@host";

/** Read the sender's origin store before adding a forwarding host suffix. Unknown keeps the existing hint. The database is
 *  opened only for a sender with an issued address's shape, alone or carried from another host, which a seat never has. An
 *  issued route a queue transfer mapped to another name isn't recognized, so that sender gets the ordinary reply hint. */
export function isIssuedConversationSender(sender: string | undefined): boolean {
  if (!sender || !hasIssuedAddressShape(sender)) return false;
  try {
    const db = openLocalDbReadonly();
    try { return isIssuedConversationAddress(db, sender); }
    finally { db.close(); }
  } catch { return false; }
}

export function wrapSendBody(
  sender: string | undefined,
  recipient: string,
  body: string,
  meta?: EnvelopeMeta,
): string {
  // P18 DELIVER-AND-LABEL: an env-less dispatch no longer refuses; the CLI RE-GAINS the honest
  // `<unknown sender>` fallback so an unattributable send is DELIVERED with a truthful marker (the daemon
  // half delivers-and-labels the header-absent write — no laundering, no downstream 401). Byte-identical
  // with the daemon twin wrapPaneEnvelope across the full input domain.
  //
  // FOUNDER ROOT INVARIANT (2026-08-27, supersedes 51-09 incr 3 always-suffix): the sender
  // renders EXACTLY AS RECEIVED — bare member@rig locally (copy-paste reply hint), and a
  // cross-host caller constructs the origin triple at the forwarding boundary before wrapping.
  const senderLabel = sender && sender.trim().length > 0 ? sender : SENDER_FALLBACK;
  // Only reply classification uses the bare address; From and the destination retain the origin host.
  const senderParts = senderLabel.split("@");
  const personAddress = senderParts.length === 3 && senderParts[2] ? senderParts.slice(0, 2).join("@") : senderLabel;
  const header = [`From: ${senderLabel}`, renderToLine(recipient, meta?.scope)];
  if (meta?.networkRequester) header.push(`Requester: ${meta.networkRequester.replace(/[\r\n]/g, " ")} (via network hub)`);
  if (meta?.stampISO) {
    // GHOST-STAGE (g): the sender's occupant generation rides the Sent: line as a short suffix
    // (first8 of the uuid — discriminates at per-node scale; the ledger keeps the full uuid for
    // exact joins). ABSENT gen ⇒ OMIT the suffix entirely — never "gen unknown", never a forged
    // value. The suffix is positionally bound to the Sent: header line (a body line, always after
    // the first "---", can contain " · gen …" but cannot inject a Sent: line — containment).
    const genSuffix = meta.genUuid && meta.genUuid.length > 0 ? ` · gen ${meta.genUuid.slice(0, 8)}` : "";
    header.push(`Sent: ${renderShortStamp(meta.stampISO)}${genSuffix}`);
  }
  const reply = senderLabel.endsWith("@external")
    ? meta?.senderRegistered === false
      ? `↩ No reply route: ${senderLabel} isn't a registered person (rig gateway human list lists who's registered).`
      : meta?.replyToQitem
        ? `↩ Reply if needed (to ask them to decide instead: --human-intent decision, no --reply-to, saying which message it follows): rig queue create --destination ${senderLabel} --human-intent update --reply-to ${meta.replyToQitem} --summary "<one line>" --body "..." --verify`
        : `↩ Reply if needed: rig queue create --destination ${senderLabel} --summary "<one line>" --body "..." --verify`
    : meta?.senderIssuedConversation === true
      ? `↩ Reply if needed (the person's conversation reads it when it next looks): rig queue create --destination ${senderLabel} --summary "<one line>" --body "..." --verify`
    : senderLabel === SENDER_FALLBACK && meta?.defaultReturnRoute
      ? `↩ Sent from a plain shell, so there's no sender to reply to. Its default return route is ${meta.defaultReturnRoute}, this machine's default person. To ask them, which grants no approval: rig queue create --destination ${meta.defaultReturnRoute} --human-intent decision --summary "<one line>" --body "..." --verify (it shows in their Needs you, and their answer comes back to you).`
    : senderLabel === SENDER_FALLBACK && meta?.noReturnRoute
      ? noReturnRouteLine(meta.noReturnRoute)
    : personAddress === UNATTRIBUTED_PERSON
      ? `↩ ${senderLabel} names no person: a reply there asks no one. It waits on Steering and in the Feed, and OpenRig reports it as undeliverable. To ask the person back, use their registered address (rig gateway human list lists who's registered).`
    : isHumanSeatSessionRef(personAddress)
      ? `↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination ${senderLabel} --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify`
      : meta?.senderReachable === false
        ? noSessionReplyLine(senderLabel, meta.personDiscovery)
        : `↩ Reply: rig send ${senderLabel} "..."`;
  return [...header, "---", body, "---", reply].join("\n");
}

/**
 * 1b45cf21 — remediation after an ACTUAL transport failure, in the repo's
 * fact / consequence / action shape (`daemon-lifecycle.ts:61-73`).
 *
 * Deliberately NOT `daemonNotRunningError()`: that helper's text ("Daemon not
 * running." + restart advice) is the probe-derived claim that was
 * removed. The SHAPE is reused; the TEXT is not.
 *
 * A connection error can follow delivery; only positive no-connect evidence
 * earns a non-delivery claim. Share that distinction with remote sends. The
 * diagnostic action asserts no daemon state: with an env URL set,
 * that command's own probe can report `stopped` for a mere timeout
 * (`daemon-lifecycle.ts:575-585`) — the same false-stopped class this slice
 * exists to remove — so the copy names that limitation instead of hiding it,
 * and gates `rig daemon start` behind operator confirmation.
 *
 * Shared by both local paths so single-seat and fan-out remediation are
 * IDENTICAL BY CONSTRUCTION rather than by hand-maintained duplication.
 */
function printTransportFailure(err: DaemonConnectionError, opts?: { json?: boolean }): void {
  // Remediation values are defined ONCE; the human path adds its two-space
  // indentation at render so the existing three-line output stays byte-identical,
  // while the --json envelope carries the clean strings. Same
  // {error:{fact,consequence,action}} shape as printDaemonNotRunning
  // (daemon-lifecycle.ts) so an agent on the --json path gets a parseable record
  // instead of empty stdout plus human prose on stderr.
  const fact = err.message;
  // A timeout or lost connection can hide a completed send. Use the existing
  // remote-request classification rather than treating every non-timeout as unsent.
  const outcomeUnknown = requestMayHaveArrived(err);
  const consequence = outcomeUnknown
    ? "Delivery UNCONFIRMED — the daemon may have received and delivered the message."
    : "The message was not sent.";
  const action = outcomeUnknown
    ? "Reconcile by EFFECT before any resend: check the target (rig capture <session>). " + UNCONFIRMED_SEND_GUIDANCE
    : "Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped. " +
      "If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port. " +
      "If the daemon is confirmed stopped, run 'rig daemon start'.";
  if (opts?.json) {
    console.log(JSON.stringify({ error: { fact, consequence, action } }));
    return;
  }
  console.error(fact);
  console.error(`  ${consequence}`);
  console.error(`  ${action}`);
}

/** Ordinary messages require content; explicit key input only requires nonzero bytes. */
export function refuseEmptyMessage(body: string, verb: "send" | "broadcast", json = false, explicitInteraction = false): boolean {
  if (explicitInteraction ? body.length > 0 : body.trim().length > 0) return false;
  const fact = `rig ${verb}: message is empty or whitespace-only.`;
  const consequence = "The message transport did not run and nothing was delivered.";
  const action = "Check whether shell backtick or $() substitution collapsed the argument (pass the message with --text-file <path|-> so the shell never parses it), or whether a --text-file or stdin source resolved to 0 bytes; provide non-empty content.";
  if (json) {
    console.log(JSON.stringify({ ok: false, error: { fact, consequence, action } }));
  } else {
    console.error(`Error: ${fact}\n${consequence}\n${action}`);
  }
  process.exitCode = 1;
  return true;
}

/** The LOCAL send target. The status probe is advisory,
 *  never authoritative: a busy/wedged daemon fails the probe while the
 *  transport would succeed (the false-daemon-down incident). Resolution:
 *  the configured env alias FIRST (exact string, custom port preserved;
 *  OPENRIG_URL wins over legacy RIGGED_URL), else the status/state-derived
 *  host:port when the probe found one, else the configured file/default
 *  target (arg-less DaemonClient resolution).
 *  The ACTUAL transport call decides success — its DaemonConnectionError
 *  is the honest failure surface.
 *
 *  ff13bcdf — the probe is taken LAZILY, by this resolver, because an
 *  explicit env alias already determines the target: probing first cost
 *  ~818ms (instantly-failing probe) to ~2.05s (timeout-shaped: 5x250ms
 *  bounds + 4x200ms backoff) of pure latency on the incident path, then
 *  threw the result away at the first branch. Owning the probe here also
 *  keeps the single-seat and fan-out callers from having to sequence it
 *  identically in two places. */
export async function resolveLocalDaemonUrl(deps: Pick<StatusDeps, "lifecycleDeps">): Promise<string> {
  const envUrl = readOpenRigUrl();
  if (envUrl) return envUrl;
  const status = await getDaemonStatus(deps.lifecycleDeps);
  // Another home's daemon at this home's address is used too, through getDaemonUrl, which says whose it is.
  if ((status.state === "running" || status.otherHome) && status.port !== undefined) return getDaemonUrl(status);
  // Configured-target resolution reused verbatim from the arg-less
  // DaemonClient (env alias > ConfigStore file > default) — never a
  // hardcoded literal, so a config-file custom daemon.host/port is honored.
  return new DaemonClient().baseUrl;
}

/**
 * OPR.0.4.3.30 — Commander collector for `--to`: accepts BOTH a comma-list
 * (`--to a,b`) and repetition (`--to a --to b`), accumulating into one array.
 * Blank entries are dropped so a trailing comma is harmless.
 */
function collectSessions(value: string, previous: string[]): string[] {
  const parts = value.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return previous.concat(parts);
}

export interface SendDeps extends StatusDeps {
  /**
   * Cross-host hooks. Both default to the production loaders/executors; tests
   * inject in-package mocks so no real ssh / no real ~/.ssh / no real network
   * is touched.
   */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  crossHostRun?: (
    host: Parameters<typeof runCrossHostCommand>[0],
    argv: readonly string[],
    opts?: RunCrossHostCommandOpts,
  ) => ReturnType<typeof runCrossHostCommand>;
}

export function sendCommand(depsOverride?: SendDeps): Command {
  const cmd = new Command("send").description("Send a message to an agent's terminal");
  const getDeps = (): SendDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    // OPR.0.4.3.30 — both positionals are optional so the message can stand alone with a
    // targeting flag (`rig send --pod x "text"`). Disambiguated in the action: with a
    // targeting flag the FIRST positional IS the message; without one it's `<session> <text>`.
    .argument("[session]", "Target session name for a single-seat send (e.g. dev-impl@my-rig)")
    .argument("[text]", "Message text to send (or --text-file)")
    .option("--text-file <path>", TEXT_FILE_HELP)
    .option("--to <sessions>", "Multi-recipient: comma-list or repeated (--to a,b or --to a --to b)", collectSessions, [] as string[])
    .option("--pod <name>", "Send to every seat in a pod (fan-out, per-recipient results)")
    .option("--rig <name>", "Send to every seat in a rig (fan-out, per-recipient results)")
    .option("--verify", "Verify pane only delivery by checking content after send. Exit 1 can mean unconfirmed, not failed: the message may have arrived, so inspect with rig capture before any resend")
    .option("--force", "Kept for older scripts: a busy seat already gets the message by default. --force never bypasses the approval/question-prompt guard, and a --force send stopped at such a prompt is refused (exit 1), not kept as a queue row")
    .option("--wait-for-idle <seconds>", "Wait until the target is explicitly idle before sending. If it's still busy, or its activity is unknown, when the wait ends, nothing is sent (exit 1) and nothing is kept to send later; put separate work in a queue row (rig queue create)")
    .option("--raw", "Send exact text/keystrokes without the From/To messaging envelope (still guarded against interactive prompts)")
    .option("--dangerously-interact", "DANGEROUS: type an answer as keystrokes into an interactive prompt (implies --raw; requires --reason). Letters can select menu shortcuts; CR/ESC act as keys. Enter is added for the complete visibly staged answer, or away from a recognized prompt when the input box can't be found or read.")
    .option("--type-without-checking", "With --dangerously-interact: type without reading or clearing existing input; may join or submit that text")
    .option("--reason <text>", "Why the prompt is being driven (required with --dangerously-interact; recorded in the audit log)")
    .option("--urgent", "Mark this message urgent: it types at seats whose interruption level holds other messages. Anyone may mark one; the recipient sees who did")
    .option("--host <id>", "Send on a remote host declared in ~/.openrig/hosts.yaml (ssh hosts shell out; http hosts go CLI-direct to the remote daemon)")
    .option("--from <session>", "DEPRECATED + IGNORED (P21 I4). The rendered From:/actor now DERIVES from the transport identity ($OPENRIG_SESSION_NAME, stamped as X-OpenRig-Session) — never a caller-supplied string, which was specimen-5's forgeable surface. Cross-host origin is carried by the relay re-stamping from its authenticated context.")
    .option("--context <ref>", "Deliver a context pack by its path-like ref (e.g. packs/compaction-restore). The resolved content is sent; an oversized ref is flagged as 'walk-sized'.")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  rig send dev-impl@my-rig "Context update: QA approved. Proceed."
  rig send dev-impl@my-rig "message" --verify
  rig send --to dev-impl@my-rig,dev-qa@my-rig "message to two seats"
  rig send --pod dev "message to the whole dev pod"
  rig send --rig my-rig "message to the whole rig"
  rig send dev-impl@my-rig "safe proof prompt" --wait-for-idle 30 --verify
  rig send dev-impl@my-rig "message" --json
  rig send --host remote-dev dev-impl@my-rig "remote message" --verify
  rig send dev-impl@my-rig@vps-b "host-qualified target sugar (suffix must be a registered host id)"

Targeting: a bare seat (single send), OR one of --to / --pod / --rig (fan-out).
Fan-out reports per-recipient results + an "N/M delivered" summary; one recipient's
guard refusal does NOT block the others. Each recipient gets its own From/To envelope.

Sender: the From: line names the seat this shell belongs to; from anywhere else
a message arrives from <unknown sender>. To say who it's from, send a queue item
with a declared source (recorded as declared; a registered human in
rig gateway human list gets a reply route):
  rig queue create --source <you>@external --destination <seat> --summary "<one line>" --body-file <file>
or join this shell to a seat so its sends carry the seat's name
(rig attach --help covers adding the shell as a new member):
  eval "$(rig attach --self --rig <rigId> --node <logicalId> --print-env)"
A message creates no task. From a plain shell, its default return route is the
default person of the daemon it goes to (rig gateway default there): the seat is
told to ask that <id>@external address, and the answer comes back to the seat. The route approves
nothing. With no default person there is no route, and the result says how to
set one. To hand a seat work from your own conversation, so its questions come
back to that conversation, create a queue task instead:
  rig queue create --destination <seat> --return-route auto --summary "<the goal in a sentence>" --body-file <file>
A task created on another host (--host) doesn't bring the seat's questions back here.

The two-step send pattern (paste text, wait, submit Enter) is handled
automatically. A typed message to a Claude Code seat counts as sent when Claude
reports taking it (for a seat whose hooks don't report, when its input box no
longer shows the message). A Codex seat needs a recognized empty input box;
an unreadable or changed box remains unconfirmed. If OpenRig's own text is still in the box, it
presses Enter again, at most twice, and --verify's check can send one more
guarded Enter (not when the seat reported taking it). When OpenRig can't confirm, a send reads "Typed
into <seat>, unconfirmed: …" instead of "Sent to <seat>"; a plain send still
exits 0. Look with rig capture before any resend. By default a send is
stopped only on POSITIVE evidence the target
is at an interactive prompt or permission block (so a message can never
select/approve another agent's prompt). Nothing is typed then. At an
approval or question prompt, a plain single-seat send from a seat OpenRig can
name (this shell belongs to a seat) is kept as one queue row for that seat,
delivered at its next turn; nothing answers the prompt. It
prints "Kept as queue row <id>" and exits 0. Kept is not read. The send is
refused instead (exit 1) from a plain shell with no seat, for each
recipient of --to / --pod / --rig, and with --force, --raw or
--wait-for-idle. When the target's activity CANNOT be
determined (unknown / missing / stale telemetry) the send PROCEEDS with an
advisory note — telemetry is advisory, not authority over whether agents can
communicate. Use --wait-for-idle to send only after explicit idle evidence. Use
--verify to confirm the message appeared in the pane only; it is not agent
acknowledgement, except that a send the seat reported taking (above) skips its
screen check. Local and HTTP sends wait up to 60 s for the response, plus any
--wait-for-idle duration. A timeout or missing pane text does not prove the
message was not delivered: a busy agent can hold input off-screen. Reconcile
with the recipient before resending or filing the same work as a queue item.
With transport.verify_input_box on, a Claude Code or Codex send
reads verified only when the seat was proven idle before the paste (its screen
matched an idle layout recorded from Claude Code 2.1.296 or Codex 0.160.0; a
screen that names another version reads unconfirmed, and a matching layout that
shows no version is evidence about the layout, not the version) and its input
box held the exact text, word boundaries kept, before Enter and was empty after
it: the box was cleared, normally by that Enter (a clear by anything else at
that moment, or a text the agent runs as a command, looks the same). A Claude
Code seat OpenRig launched counts as idle in any posture it launches when the
row two above its empty box is the last turn's completion row ("✻ Cooked for 9s
· done 5:24 PM", time of day today) or, before its first turn, blank under the
welcome banner; a blank row under transcript text, or anything else there, reads
unconfirmed. On Claude Code only a text shown inline in the box can verify: a
multi-line text, including every enveloped send and queue wake, collapses to a
paste label and reads unconfirmed. A send to a busy seat, or to a seat whose
screen is not a known idle layout, always reads unconfirmed; a turn that starts
in the ~200 ms before Enter is caught only when the screen shows it. An audited
prompt answer (--dangerously-interact) is not checked and reads unconfirmed.
The extra reads add up to about 500 ms before Enter and 500 ms before the reply
(budgets, not guarantees).

A mid-task/busy target now sends-with-advisory by default (busy is not a block).
--force is kept for older scripts and changes nothing at a busy seat, but it is
not a no-op: it never bypasses the interactive-prompt/permission guard, a --force
send at such a prompt is refused (exit 1) rather than kept as a queue row, and it
can't be combined with --wait-for-idle. Use --raw to send exact text/keystrokes
without the From/To envelope (e.g. a slash command); it is still guarded. A
terminal seat (runtime: terminal) always gets the exact text, because its shell
would run the envelope lines; the output says so. Use
--dangerously-interact --reason "<why>" to DELIBERATELY drive a prompt (select an
option or approve a permission) — the only override of the prompt guard; it
implies --raw and is audit-logged. The answer is typed as keystrokes: letters may
be menu shortcuts, and CR/ESC act as keys. An Enter is added when the complete
answer is visibly staged in a recognized text input, and, away from a recognized
prompt or menu, when the input box can't be found or read (the result says so).
At a native OMP menu, send a single Up or Down arrow escape sequence per call.
OpenRig sends that named key once. Inspect the highlighted choice in the terminal.
Combining --verify with
--dangerously-interact never adds an automatic submit retry, even when the daemon
did not detect a prompt or did not report its disposition. Unknown consumption
is not a send failure. On a managed seat with the delivery guard attached, a
non-menu override reads the visible input immediately before pasting: typed or
pasted text stops the send and is shown only to you, separately from recognized
dim suggestions. Collapsed paste contents and unrecognized inputs are not known.
Inspect the native terminal, deliberately clear its prompt with native/tmux
controls, then retry. Manual clearing runs outside OpenRig's lease and observation
checks and is not recorded. An input that can't be read doesn't stop the send:
the answer is typed, nothing is cleared, the result says the input couldn't be
read, and the answer may join or submit what is there.
--type-without-checking explicitly skips this read;
it does not clear anything and may join or submit existing text. Human typing
can still race a capture and paste; the check is not atomic.

Exit status:
  0  The message was typed into the seat, including "Typed into <seat>,
     unconfirmed". Or it was kept as a queue row, not typed: exit 0,
     including with --verify, which has nothing typed to check.
  1  It was refused. Or it reached no seat's terminal and was kept only in
     the outbox ("Recorded, not delivered"; the Destination status line says
     why: no seat or rig by that name, an archived rig, a hosted member, a
     conversation that reads the queue, or a status that couldn't be read).
     Or the seat's own typing setting held it ("Retained, not delivered"):
     it's saved with its reason and outbox ids, and rig seat held-messages
     lists it. A message kept while the seat wakes, or after its wake
     fails, also exits 1. It is saved for later delivery, but this attempt
     has not delivered it. A failed wake may need recovery.
     Or, with --verify or a native receipt, its effect isn't
     confirmed. Or a daemon couldn't be reached, or its answer was lost: a
     lost answer may still have delivered the message, so check with rig
     capture before resending. With --to, --pod or --rig, one held or failed
     recipient makes the command exit 1; the summary counts held ones apart
     ("1/2 delivered, 1 held"), and the other recipients' sends stand.
  2  This machine's daemon answered with a server error (HTTP 5xx). A
     native receipt's server error, a --json fan-out's and a --host send's
     exit 1.
An exit status never means the agent read the message.
Exit 0 alone doesn't prove the agent took the message: it doesn't tell "Sent
to <seat>" from "Typed into <seat>, unconfirmed". Read the printed result, or
the JSON outcome.
A nonzero exit is not blanket permission to resend: a lost response may have
delivered, and a retained draft-only attempt may still have recovery pending.
Inspect the recorded outcome before deciding what to do.
Do not resend just because of the exit status: read the returned reason and
inspect the original held message (rig seat held-messages <seat>). In --json,
ok: true means the request was accepted; outcome: retained and sent: false
mean it has not been delivered.

--host sends on a remote host declared in ~/.openrig/hosts.yaml. The host
entry's transport decides the path: ssh hosts run the same command via
single-hop ssh (SSH success is NOT verify success: the remote rig's
'Verified: yes/no' line is what counts and is surfaced verbatim); http hosts
(e.g. pair-registered) go CLI-direct to the remote daemon's send route — the
result and verify verdict are the REMOTE's, verbatim. That direct call doesn't
go through this machine's daemon, so a typing_off list this machine keeps for
that host (rig host edit --typing-off) doesn't apply to it. A target
pod-seat@rig@location names the seat at a machine: this machine when the
location is its id; else the registered host whose machine id it is (declared,
or learned by rig host doctor); else the host with that name in hosts.yaml,
and the result says which machine that is. On a machine connected to a
network, a location nothing here knows is refused: the network carries work,
not terminal input (rig queue create --destination). --host names a registered
host directly (explicit --host > the address > persisted selection; naming two
different hosts is an error).`)
    .action(async (session: string | undefined, text: string | undefined, opts: { textFile?: string; to?: string[]; pod?: string; rig?: string; verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; typeWithoutChecking?: boolean; reason?: string; urgent?: boolean; host?: string; from?: string; context?: string; json?: boolean }) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly. OPR.0.4.6.MH4 §4: the raw flag is kept
      // so the single-seat target sugar can slot BETWEEN explicit and
      // selection (explicit > sugar > selection).
      const explicitHost = opts.host;
      opts.host = resolveEffectiveHost(opts.host);
      const waitForIdleMs = parseWaitForIdleMs(opts.waitForIdle);
      if (opts.force && waitForIdleMs !== undefined) {
        console.error("--wait-for-idle cannot be combined with --force");
        process.exitCode = 1;
        return;
      }
      if (waitForIdleMs === null) {
        console.error("--wait-for-idle must be a positive number of seconds");
        process.exitCode = 1;
        return;
      }
      // OPR.0.4.1.10 — the danger override requires a reason (for the audit) and cannot compose with
      // wait mode. Reject locally before contacting the daemon.
      if (opts.typeWithoutChecking && !opts.dangerouslyInteract) {
        console.error("--type-without-checking requires --dangerously-interact and --reason");
        process.exitCode = 1; return;
      }
      if (opts.dangerouslyInteract && (!opts.reason || opts.reason.trim().length === 0)) {
        console.error("--dangerously-interact requires --reason \"<why>\" (recorded in the audit log)");
        process.exitCode = 1;
        return;
      }
      if (opts.dangerouslyInteract && waitForIdleMs !== undefined) {
        console.error("--dangerously-interact cannot be combined with --wait-for-idle");
        process.exitCode = 1;
        return;
      }

      // OPR.0.4.3.30 — targeting-mode resolution. Exactly one of: a bare seat, --to, --pod, --rig.
      const toList = opts.to && opts.to.length > 0 ? opts.to : undefined;
      const fanModes = [toList ? "to" : null, opts.pod ? "pod" : null, opts.rig ? "rig" : null].filter(Boolean);
      if (fanModes.length > 1) {
        console.error("Choose exactly ONE target: a seat, --to, --pod, or --rig (not several).");
        process.exitCode = 1;
        return;
      }
      const isFanOut = fanModes.length === 1;
      // A message from a file or stdin takes the text argument's place (the first positional with --to/--pod/--rig),
      // so the shell never parses it.
      if (opts.textFile !== undefined) {
        const fileText = await readMessageFile(opts.textFile, isFanOut ? session : text, undefined, Boolean(opts.json));
        if (fileText === undefined) return;
        if (isFanOut) session = fileText; else text = fileText;
      }

      // --context is single-seat LOCAL in v1. Reject fan-out here; the
      // cross-host check follows target resolution so a self-qualified target
      // can override a persisted remote selection.
      if (opts.context && isFanOut) {
        console.error("--context is supported on a single-seat LOCAL send in v1 (not with --to/--pod/--rig or --host).");
        process.exitCode = 1;
        return;
      }

      const deps = getDeps();

      // P18 DELIVER-AND-LABEL — the seat boundary no longer refuses. Resolve the sender from the seat env
      // (OPENRIG_SESSION_NAME/RIGGED_SESSION_NAME; --from is deprecated + ignored); when it is unresolvable
      // the dispatch STILL proceeds carrying the honest `<unknown sender>` marker and a NULL actorSession —
      // never a forged actor. `seatSender` is therefore `string | undefined` and is threaded through every
      // dispatch path (fan-out, cross-host, single-seat). Mirrors the daemon half, which delivers-and-labels
      // the header-absent write (no 401): unverified is labelled unknown, never laundered to verified.
      const seatSender = resolveSenderSession();

      if (isFanOut) {
        // With a targeting flag the FIRST positional IS the message; a second positional (or a
        // bare seat name) means the caller mixed a single-seat and a fan-out target — reject.
        if (text !== undefined) {
          console.error("A bare seat name cannot be combined with --to/--pod/--rig. Provide only the message.");
          process.exitCode = 1;
          return;
        }
        const message = session;
        if (message === undefined) {
          console.error("Provide a message to send.");
          process.exitCode = 1;
          return;
        }
        if (refuseEmptyMessage(message, "send", Boolean(opts.json), Boolean(opts.dangerouslyInteract))) return;
        if (opts.host) {
          console.error("--host (cross-host) supports single-seat sends only; --to/--pod/--rig are local.");
          process.exitCode = 1;
          return;
        }
        if (waitForIdleMs !== undefined) {
          console.error("--wait-for-idle is not supported with a multi/pod/rig target (cumulative wait risks a client timeout). Send single-seat, or drop --wait-for-idle.");
          process.exitCode = 1;
          return;
        }
        await runFanOutSend({ toList, pod: opts.pod, rig: opts.rig, message, opts, deps, seatSender });
        return;
      }

      // --- Single-seat path (byte-identical to pre-0.4.3.30) ---
      // Atom 6b: --context supplies the payload, so <text> is optional with it.
      if (session === undefined || (text === undefined && !opts.context)) {
        console.error("Usage: rig send <session> <text>  (or rig send <session> --text-file <path|->, rig send <session> --context <ref>, or --to/--pod/--rig <message> for fan-out)");
        process.exitCode = 1;
        return;
      }
      if (!opts.context && refuseEmptyMessage(text!, "send", Boolean(opts.json), Boolean(opts.dangerouslyInteract))) return;

      // The endpoint selects delivery; the local durable store identifies the origin.
      const localDaemonUrl = await resolveLocalDaemonUrl(deps);
      const selfHostId = await fetchSelfHostId(deps.lifecycleDeps, localDaemonUrl);

      // OPR.0.4.6.MH4 §4 — the `agent@rig@host` target sugar (single-seat
      // only; the fan-out positional is message text). Suffix must match a
      // REGISTERED host id, else the target passes through unchanged and
      // the hint rides any later failure. Precedence: explicit --host >
      // sugar > persisted selection (already folded into opts.host above).
      // 51-09 incr 3: a suffix == this host's self-id strips-and-routes-home.
      // 0.8.2: a location this machine doesn't know is refused when it's on a network (the network carries
      // work, not terminal input); `@<network id>` is stripped only for this machine's own network. A network
      // view the daemon can't give refuses nothing: the target goes as it would off a network, and that's said.
      const targetResolution = await resolveCrossHostTarget(session, explicitHost, deps.hostRegistryLoader, selfHostId, undefined,
        () => loadCrossHostNetworkView(deps.clientFactory(localDaemonUrl)));
      if (!targetResolution.ok) {
        console.error(targetResolution.error);
        process.exitCode = 1;
        return;
      }
      session = targetResolution.target;
      const crossHostHint = targetResolution.hint;
      if (targetResolution.warning) console.error(targetResolution.warning);
      if (targetResolution.notice) console.error(targetResolution.notice);
      opts.host = targetResolution.localHost ? undefined : explicitHost ?? targetResolution.sugarHost ?? opts.host;

      // Reject --context after resolving the target, before a remote send can
      // silently drop the context or forward an empty message.
      if (opts.context && opts.host) {
        console.error("--context is supported on a LOCAL send in v1 (not with --host or an agent@rig@host cross-host target).");
        process.exitCode = 1;
        return;
      }

      // --- Cross-host short-circuit (CLI-side; ssh shell-out or the MH-4 http branch; daemon untouched) ---
      if (opts.host) {
        // text is validated-defined here: --context is rejected with --host (above,
        // for both explicit and sugar forms), and the single-seat (no text && no
        // context) guard requires it on this path.
        const originId = await resolveOriginSelfHostId(deps.lifecycleDeps);
        await runCrossHostSend(opts.host, session, text!, opts, deps, waitForIdleMs, crossHostHint, originId, seatSender);
        return;
      }

      // The status probe is ADVISORY (target discovery
      // only); the actual transport is authoritative. A probe-timeout or
      // running/unhealthy verdict no longer refuses the send. ff13bcdf —
      // the resolver takes that probe lazily, and skips it entirely when an
      // explicit env alias already names the target.
      const client = deps.clientFactory(localDaemonUrl);
      // P21 I4: the rendered From: (specimen-5's forged surface) derives from the SEAT ENV, never
      // --from. --from is deprecated + ignored here (its cross-host origin-carry is superseded by the
      // relay re-stamping from its authenticated context). Env == the X-OpenRig-Session the DaemonClient
      // stamps, so the client-side From: + the body actor stay consistent with the daemon's derived actor.
      const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
      // --raw (and --dangerously-interact, which implies it) send EXACT text with no messaging envelope.
      const raw = Boolean(opts.raw || opts.dangerouslyInteract);

      // Atom 6b: --context resolves a pack ref to its whole content (all-or-nothing
      // — a missing member aborts before any send) and delivers it. A message +
      // --context sends the message then the context, blank-line separated. An
      // oversized context surfaces the §4 walk-sized advisory.
      let payload = text ?? "";
      if (opts.context) {
        let resolved;
        try {
          resolved = await resolveContextRef(client, opts.context);
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }
        payload = text && text.length > 0 ? `${text}\n\n${resolved.text}` : resolved.text;
        const warn = walkSizedWarning(resolved, session);
        if (warn && !opts.json) console.log(`Advisory: ${warn}`);
      }
      if (refuseEmptyMessage(payload, "send", Boolean(opts.json), Boolean(opts.dangerouslyInteract))) return;
      // Send/broadcast header (ruling 03c35295): a directed `rig send` is a DM — stamp it at send-time
      // (Sent: MM-DD HH:MMZ) so transcripts are timestamped; the To line stays the single recipient.
      // From a plain shell (no sender), this machine's default person is the send's default return route: named in the reply
      // line and to the daemon for the receipt, never as the sender. With none, the receipt says why and how to set one. A send
      // relayed from another host runs here over SSH; this machine's person isn't who sent it, so it carries none.
      const relayedHere = process.env[SEND_FROM_ANOTHER_HOST_ENV] === "1";
      const fallbackRoute = !raw && !senderSession && !relayedHere ? await receivingDefaultPerson(client) : undefined;
      const defaultReturnRoute = fallbackRoute && "address" in fallbackRoute ? fallbackRoute.address : undefined;
      const noReturnRoute = fallbackRoute && "reason" in fallbackRoute ? fallbackRoute.reason : undefined;
      const outboundText = raw ? payload : wrapSendBody(senderSession, session, payload, { stampISO: new Date().toISOString(), senderIssuedConversation: isIssuedConversationSender(senderSession),
        ...(defaultReturnRoute ? { defaultReturnRoute } : noReturnRoute ? { noReturnRoute } : {}) });
      let res: { status: number; data: Record<string, unknown> };
      try {
        res = await client.post<Record<string, unknown>>("/api/transport/send", {
          session, text: outboundText, exactText: raw ? undefined : payload, verify: opts.verify, force: opts.force, waitForIdleMs,
          dangerouslyInteract: opts.dangerouslyInteract, typeWithoutChecking: opts.typeWithoutChecking, reason: opts.reason, actorSession: senderSession ?? null,
          ...(opts.urgent ? { urgent: true } : {}),
          ...(raw ? { raw: true } : {}),
          ...(defaultReturnRoute ? { defaultReturnRoute } : noReturnRoute ? { noDefaultReturnRoute: noReturnRoute } : {}),
          // Run by `rig send --host` over SSH for a caller on another host, which reads this receipt there.
          ...(relayedHere ? { fromAnotherHost: true } : {}),
        }, transportRequestOptions(waitForIdleMs));
      } catch (err) {
        if (err instanceof DaemonConnectionError) {
          // The REAL transport outcome, honestly surfaced (names the
          // configured target + the underlying error) — never the bare
          // probe-derived restart line. 1b45cf21 adds the actionable next
          // step after that real failure.
          printTransportFailure(err, { json: opts.json });
          process.exitCode = 1;
          return;
        }
        throw err;
      }

      // Context beside the send's own result: the seat was in a managed compaction or restore when it ran, at its usage
      // limit, or had an unsettled permission or elicitation request.
      const notices = [res.data["managedCompaction"], res.data["usageLimit"], res.data["inputRequest"]]
        .map(context => (context as { notice?: unknown } | undefined)?.notice).filter((notice): notice is string => typeof notice === "string");
      const printContextNotices = (write: (line: string) => void) => { for (const notice of notices) write(`Notice: ${notice}`); };
      if (!opts.json) printDestinationStatus(res.data, console.error);
      if (res.data["outcome"] === "retained") {
        console.log(opts.json ? JSON.stringify(res.data) : `Retained, not delivered to ${session}. ${String(res.data["warning"] ?? "")}`);
        if (!opts.json) printContextNotices(console.log);
        // Held: saved for the seat as it is, with its reason and outbox ids, but not delivered, so it exits 1, as rig walk stops
        // on it. Only the exit status says so: nothing here retries, retires or changes the saved message.
        process.exitCode = 1;
        return;
      }
      if (res.data["outcome"] === "queued") {
        console.log(opts.json ? JSON.stringify(res.data) : keptAsQueueRowLine(session, res.data));
        return;
      }

      if (printRecordedSend(res.data, session, Boolean(opts.json), crossHostHint)) return;
      if (printNativeSend(res.data, session, Boolean(opts.json), Boolean(opts.verify))) {
        if (!opts.json) printContextNotices(console.log);
        if (res.status >= 400) process.exitCode = 1;
        return; // Native custody never invokes the terminal-pane verifier or its remedial Enter.
      }

      // S3 wave-1 fix (r2 F2): effect classification runs BEFORE any output
      // encoding or routing, so the human and JSON encoders render the same
      // effect truth — no path may report sent/delivered from the transport
      // return alone when --verify asked for consumption.
      let effect: EffectCheck | undefined;
      if (opts.verify && res.status < 400) {
        effect = await classifyDeliveryEffect(client, session, stagedIdentityFor(payload, res.data["envelopeOmitted"] ? payload : outboundText), waitForIdleMs, res.data["promptInteraction"], opts.dangerouslyInteract, res.data["submission"], res.data["verified"]);
      }

      if (opts.json) {
        // Round-2 F1: ONE verdict — a staged-unresolved envelope carries no
        // delivered claim beside the staged effect.
        const envelope = !effect
          ? res.data
          : effectUnresolved(effect)
            ? { ...res.data, verified: false, outcome: effectSubmissionUnconfirmed(effect) ? "submission-unconfirmed" : "staged-not-consumed", effectCheck: effect }
            : { ...res.data, effectCheck: effect };
        console.log(JSON.stringify(envelope));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        if (effectUnresolved(effect)) process.exitCode = 1;
        return;
      }

      printExistingInput(res.data["existingInput"], console.error);
      if (res.status >= 400) {
        const error = res.data["error"] as string | undefined;
        console.error(error ?? `Send failed (HTTP ${res.status})`);
        printContextNotices(console.error);
        // MH-4 §4 loud-failure hint: the target was 3-part-shaped but its
        // suffix matched no registered host — name the near-miss.
        if (crossHostHint) console.error(`hint: ${crossHostHint}`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }

      // #14: a typed message the daemon couldn't confirm the agent took says so first; the advisory below says why.
      console.log(submissionReceipt(session, res.data["submission"]));
      if (res.data["envelopeOmitted"]) console.log(exactTextNote(session));
      printContextNotices(console.log);
      // OPR.0.4.3.28 correction — an `unknown`-telemetry send now PROCEEDS with a non-blocking
      // advisory (was a fail-closed refusal). Surface it on the human output, not only in --json.
      const advisory = res.data["warning"] as string | undefined;
      if (advisory) {
        console.log(`Advisory: ${advisory}`);
      }
      if (opts.verify && effect) {
        // S3 (OPR.0.5.4.6) — "sent" must mean CONSUMED, never merely typed. A
        // positive staged residual overrides the transport's answer; absence of
        // a residual proves nothing (a redrawn pane reads absent), so the
        // transport's verdict stands unchanged in that case.
        if (effect.checked && effect.state === "staged") {
          console.log("Verified: no");
          for (const line of effectHumanLines(effect, session)) console.log(line);
          if (effectUnresolved(effect)) process.exitCode = 1;
        } else {
          // Legacy line preserved verbatim (existing scripts grep `Verified:`);
          // the Delivery line below carries the honest three-outcome vocabulary
          // (OPR.99.0.6.3): `Verified: no` alone collapsed a landed-but-redraw-
          // raced send into the same line as a miss.
          const verified = res.data["verified"] as boolean | undefined;
          console.log(`Verified: ${verified ? "yes" : "no"}`);
          const outcome = res.data["outcome"] as string | undefined;
          if (outcome === "delivered") {
            // The agent's own report settled it, so --verify skipped its screen check (the Note below says so). Whether the
            // daemon checked the screen or the input box depends on its settings, so the line names only the report.
            console.log(effect.checked && effect.state === "agent-reported"
              ? "Delivery: delivered (the agent reported taking it)"
              : "Delivery: delivered (message landed; render confirmed)");
          } else if (outcome === "rendered-unconfirmed") {
            console.log(`Delivery: rendered-unconfirmed (landed; pane re-render not confirmed - confirm with: rig capture ${session})`);
          }
          for (const line of effectHumanLines(effect, session)) console.log(line);
        }
      }
    });

  return cmd;
}

/**
 * S3 (OPR.0.5.4.6) — the delivery-effect classification, run BEFORE any output
 * encoding or routing (r2 F2) so every encoder — human, JSON, fan-out — renders
 * the same effect truth. Runs the staged detector; a positive residual takes
 * the ONE guarded submit (types nothing, cannot double-deliver) and one
 * recheck, then stops. Pure classification: no printing here.
 * `agent-reported`: the daemon's result already carries the agent's own report that it took the message
 * (`submission: "reported"`), so neither the detector nor the guarded submit ran.
 * `reason`: the daemon's reason for a guarded submit it didn't press (`submit-refused`).
 */
type EffectCheck =
  | { checked: true; state: "staged"; remedy: "submitted-cleared" | "submitted-still-staged" | "submit-refused" | "submit-unconfirmed"; detail?: string; reason?: string }
  | { checked: true; state: "no-staged-residual" }
  | { checked: true; state: "agent-reported" }
  | { checked: false; why: string };

/**
 * Round-2 F2 — ONE identity source for staged evidence AND submit safety: the
 * same bytes the guarded submit's precheck verifies decide what may count as
 * THIS send's staged evidence. The identity check runs BEFORE any placeholder
 * attribution (desk-binding refinement).
 */
interface StagedIdentity {
  /** the bytes the guarded submit verifies against the pane residual */
  expectedStagedText: string;
  /** their line count — the binding for a pasted-text placeholder */
  expectedLines: number;
  /** recognizable head of the user's payload (contained in any wrap), daemon-precheck normalization */
  payloadHead: string;
}

/** A send refused before anything was typed that the daemon kept as a queue row for the seat's next turn (#5108). */
function keptAsQueueRowLine(session: string, data: Record<string, unknown>): string {
  return `Kept as queue row ${String(data["qitemId"])} for ${session}; not typed. ${String(data["warning"] ?? "")}`.trimEnd();
}

function exactTextNote(session: string): string {
  return `Note: sent as exact text, without the From/To envelope, because ${session} is a terminal seat.`;
}

function stagedIdentityFor(payload: string, expectedStagedText: string): StagedIdentity {
  return {
    expectedStagedText,
    expectedLines: expectedStagedText.split("\n").length,
    payloadHead: payload.replace(/\s+/g, "").slice(0, 24),
  };
}

async function classifyDeliveryEffect(
  client: DaemonClient,
  session: string,
  identity: StagedIdentity,
  waitForIdleMs?: number,
  promptInteraction?: unknown,
  dangerouslyInteract = false,
  submission?: unknown,
  daemonVerified?: unknown,
): Promise<EffectCheck> {
  // A prompt answer can consume itself and advance to another menu. Never
  // let generic residual matching turn observational verification into a key.
  // Our intent also covers an older daemon that cannot report the disposition,
  // and a flagged send that the daemon treated as ordinary (no detected prompt).
  if (dangerouslyInteract || promptInteraction === "enter-sent" || promptInteraction === "unverified") {
    const disposition = promptInteraction === "enter-sent" || promptInteraction === "unverified"
      ? promptInteraction : "not reported by the daemon";
    return { checked: false, why: `explicit interaction (${disposition}); consumption unverified; no automatic submit retry` };
  }
  // The agent's own report that it took this message (#14: Claude's UserPromptSubmit hook; Codex's report once its box
  // reads empty) outranks a screen read taken after it. A box still redrawing, or this detector's looser match than the
  // daemon's, would only turn a taken message into a refused Enter, so no screen check and no extra Enter.
  // Unless the daemon's own configured check (transport.verify_input_box) still said verified: false: a report doesn't
  // overrule that negative, so the staged check and its guarded Enter run as for any unconfirmed send.
  if (submission === "reported" && daemonVerified !== false) return { checked: true, state: "agent-reported" };
  const probe = await detectStagedAtPrompt(client, session, identity);
  if (probe.state === "unchecked") return { checked: false, why: probe.why };
  if (probe.state === "not-staged") return { checked: true, state: "no-staged-residual" };
  let enter: { status: number; data: Record<string, unknown> };
  try {
    enter = await client.post<Record<string, unknown>>("/api/transport/send", {
      session,
      submitOnly: true,
      expectedStagedText: identity.expectedStagedText,
      expectedStagedLineCount: identity.expectedLines,
    }, transportRequestOptions(waitForIdleMs));
  } catch (err) {
    return { checked: true, state: "staged", remedy: "submit-unconfirmed", detail: (err as Error).message };
  }
  if (enter.status >= 400) {
    const phase = enter.data?.["inputPhase"];
    const reason = enter.data?.["reason"];
    const unconfirmed = phase === "attempted" || phase === "written"
      || (phase !== "not_reached" && enter.data?.["sent"] !== false && (reason === "submit_failed" || enter.status >= 500));
    return { checked: true, state: "staged", remedy: unconfirmed ? "submit-unconfirmed" : "submit-refused", detail: (enter.data?.["error"] as string | undefined) ?? `HTTP ${enter.status}`,
      ...(!unconfirmed && typeof reason === "string" ? { reason } : {}) };
  }
  const recheck = await detectStagedAtPrompt(client, session, identity);
  if (recheck.state === "unchecked") return { checked: true, state: "staged", remedy: "submit-unconfirmed", detail: recheck.why };
  return recheck.state === "staged"
    ? { checked: true, state: "staged", remedy: "submitted-still-staged" }
    : { checked: true, state: "staged", remedy: "submitted-cleared" };
}

/** Renders an EffectCheck on the human surface — shared wording across the
 *  single-send and fan-out paths so the report is identical everywhere. */
function effectHumanLines(effect: EffectCheck, session: string): string[] {
  if (!effect.checked) {
    return [`Note: the pane-effect check could not run (${effect.why}); the verdict above is transport-level only.`];
  }
  if (effect.state === "no-staged-residual") return [];
  if (effect.state === "agent-reported") return [
    `Note: ${session} reported that it took the message, so --verify skipped its own screen check and extra Enter.`,
  ];
  if (effect.remedy === "submit-unconfirmed") return [
    `Delivery: submission unconfirmed — the text was staged before one guarded Enter attempt, but the result could not be confirmed (${effect.detail}). Inspect with: rig capture ${session}`,
  ];
  // The send's own Enter went through; only this extra one wasn't pressed. The daemon's "Nothing was submitted" refers to
  // the extra Enter, so it never heads this line: the message itself may well have been taken.
  if (effect.remedy === "submit-refused") return [
    `Delivery: unconfirmed — the message may have arrived; don't send it again. OpenRig pressed no extra Enter${effect.reason === "staged_mismatch"
      ? ", because when it looked again it couldn't find the message in the input box"
      // Only the reason: the daemon's own text for a refused extra Enter ends "No text was sent.", which is about that Enter, not the message.
      : `: the daemon refused that extra Enter (${effect.reason ?? "no reason given"})`}. Check with: rig capture ${session}`,
  ];
  const out = ["Delivery: staged, not consumed (checked: post-send pane capture; observed: the sent text is still at the prompt — typed, never submitted)"];
  if (effect.remedy === "submitted-cleared") {
    out.push("Remedy: one guarded Enter submitted — the staged text left the prompt.");
  } else if (effect.remedy === "submitted-still-staged") {
    out.push(`Remedy: one guarded Enter submitted, but the text is STILL at the prompt — not consumed; stopping here (one submit is the contract). Inspect with: rig capture ${session}`);
  }
  return out;
}

/** True when a staged detection did not end consumed — a non-silent failure. */
function effectUnresolved(effect: EffectCheck | undefined): boolean {
  return !!effect && effect.checked && effect.state === "staged" && effect.remedy !== "submitted-cleared";
}

function effectSubmissionUnconfirmed(effect: EffectCheck | undefined): boolean {
  return !!effect && effect.checked && effect.state === "staged" && (effect.remedy === "submit-unconfirmed" || effect.remedy === "submit-refused");
}

/**
 * S3 (OPR.0.5.4.6) — the staged-at-prompt detector, walk's staged-evidence
 * primitive generalized to plain sends. POSITIVE evidence only: text rendered
 * in the input-box region (on or after the LAST prompt line — scrollback above
 * it never counts) or the TUI's pasted-text placeholder. It proves STAGED; it
 * can never prove consumed (a redrawn pane reads absent — capture absence is
 * not evidence), so callers treat a non-staged answer as "no override", not as
 * a consumption proof.
 */
async function detectStagedAtPrompt(
  client: DaemonClient,
  session: string,
  identity: StagedIdentity,
): Promise<{ state: "staged" | "not-staged" } | { state: "unchecked"; why: string }> {
  let cap: { status: number; data: Record<string, unknown> };
  try {
    cap = await client.post<Record<string, unknown>>("/api/transport/capture", { session, lines: 50 }, { headers: terminalAuthHeaders() });
  } catch (err) {
    return { state: "unchecked", why: (err as Error).message };
  }
  const pane = cap.data?.["content"] as string | undefined;
  if (cap.status !== 200 || typeof pane !== "string") {
    return { state: "unchecked", why: (cap.data?.["error"] as string | undefined) ?? `capture HTTP ${cap.status}` };
  }
  // r2 F3: isolate the CURRENT input region FIRST — from the LAST prompt-marker
  // line to the end of the pane. Everything above it is history; a stale
  // pasted-text placeholder in scrollback is never staged evidence, and the
  // guarded submit must never fire on history.
  const lines = pane.split("\n");
  let lastPrompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROMPT_LINE_PATTERN.test(lines[i]!)) { lastPrompt = i; break; }
  }
  if (lastPrompt === -1) return { state: "unchecked", why: "no input prompt was visible in the capture" };
  const inputRegionRaw = lines.slice(lastPrompt).join("\n").replace(PROMPT_LINE_PATTERN, "");
  // IDENTITY FIRST (round-2 F2, desk-binding): the literal-residual match uses
  // the daemon submit-precheck's own normalization (strip ALL whitespace,
  // contiguous containment) so a detector-positive is compatible with the
  // guarded submit's precheck by construction.
  const norm = (s: string): string => s.replace(/\s+/g, "");
  if (identity.payloadHead.length > 0 && norm(inputRegionRaw).includes(identity.payloadHead)) {
    return { state: "staged" };
  }
  // Placeholder attribution ONLY AFTER identity: a pasted-text placeholder in
  // the current input region is staged-as-THIS-send only when its line count
  // binds to the same bytes the submit guard would verify. An unrelated
  // placeholder (someone else's staged content) is UNVERIFIABLE — never
  // staged-as-this-send, and the guarded submit must never fire on it.
  const placeholder = inputRegionRaw.match(/\[Pasted text #\d+ \+(\d+) lines\]/);
  if (placeholder) {
    const extra = Number(placeholder[1]);
    const binds = identity.expectedLines > 1 && Math.abs(extra - identity.expectedLines) <= 2;
    if (binds) return { state: "staged" };
    return {
      state: "unchecked",
      why: `a pasted-text placeholder is present in the input region (+${extra} lines) but does not match this send (${identity.expectedLines} line(s)) — unverifiable, not treated as this send; no submit issued`,
    };
  }
  return { state: "not-staged" };
}

async function runCrossHostSend(
  hostId: string,
  session: string,
  text: string,
  opts: { verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; typeWithoutChecking?: boolean; reason?: string; urgent?: boolean; from?: string; json?: boolean },
  deps: SendDeps,
  waitForIdleMs?: number,
  hint?: string,
  selfHostId?: string,
  seatSender: string | undefined = undefined,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const runner = deps.crossHostRun ?? runCrossHostCommand;

  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", hint ? `${resolved.error} (${hint})` : resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  // OPR.0.4.6.MH4 — the http transport branch: an http-registered host (the
  // founder's `pair` front door) takes the CLI-direct path to the remote
  // daemon's shipped /api/transport/send. The ssh path below stays
  // byte-verbatim for ssh hosts (transport is dictated by the host entry —
  // ssh XOR http, never a fallback).
  if (host.transport === "http") {
    await runHttpHostSend(host, session, text, opts, deps, waitForIdleMs, hint, selfHostId, seatSender);
    return;
  }

  // Reconstruct argv for the remote `rig send` invocation: every option first, then `--` and the two positionals, so a
  // message that starts with `--` (a --text-file message can) reaches the remote as the message, never as an option.
  const argv: string[] = ["rig", "send"];
  if (opts.verify) argv.push("--verify");
  if (opts.force) argv.push("--force");
  if (opts.waitForIdle !== undefined) argv.push("--wait-for-idle", opts.waitForIdle);
  if (opts.raw) argv.push("--raw");
  if (opts.dangerouslyInteract) argv.push("--dangerously-interact");
  if (opts.typeWithoutChecking) argv.push("--type-without-checking");
  if (opts.reason !== undefined) argv.push("--reason", opts.reason);
  if (opts.urgent) argv.push("--urgent");
  // Sender provenance: the ssh relay re-runs `rig send` on the remote, which
  // would otherwise resolve ITS OWN session and degrade the envelope sender
  // to "unknown". Carry the origin so the remote envelope names the originating
  // session. Plumbing, not a gate.
  // P21 I4 rail 2: the origin is THIS relay's authenticated context ($OPENRIG_SESSION_NAME),
  // never a caller-supplied --from string (deprecated + ignored). NOTE: the remote now derives
  // From:/actor from ITS X-OpenRig-Session header, so the proper cross-host re-stamp is to set the
  // remote env (OPENRIG_SESSION_NAME=originTriple) rather than the --from argv below — the argv is a
  // deprecated no-op on the shipped remote pending that runner env-plumbing (flagged to orch).
  const originSender = seatSender; // P18: origin seat env, or undefined → remote renders the unknown-sender marker.
  // 51-09 increment 3: carry the ORIGIN's full <member>@<rig>@<selfHostId> triple
  // so the remote envelope names the ORIGIN host, not the relay's. Append this
  // host's self-id only when the origin isn't already a triple (a --from already
  // carrying an origin triple is preserved verbatim — never re-stamped).
  const originTriple =
    originSender && selfHostId && originSender.split("@").length < 3
      ? `${originSender}@${selfHostId}`
      : originSender;
  if (originTriple) argv.push("--from", originTriple);
  if (opts.json) argv.push("--json");
  argv.push("--", session, text);

  // A2 (P23): ADDITIVELY set OPENRIG_SESSION_NAME=<origin triple> on the remote command line so the
  // remote's rig derives the ORIGIN identity from its env (the shipped derivation path), not its own
  // seat. --from STAYS on argv above (a pre-I4 remote still reads origin from it; the argv removal is a
  // separate P23-D1-gated increment). Same triple for both, composed once above.
  // The remote `rig send` tells its daemon the caller is on this host, where its receipt is printed.
  const result = await runner(host, argv, { ...(originTriple ? { originTriple } : {}), fromAnotherHost: true });

  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host) },
      result,
    }));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (result.ok) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  // The remote `rig send` ran and exited nonzero (a refusal, "Recorded, not delivered", an unconfirmed --verify): its own
  // result lines come first, verbatim, before the one-line failure.
  if (result.failedStep === "remote-command-failed" && result.stdout) process.stdout.write(result.stdout);
  emitCrossHostFailure(host.id, hostDisplayTarget(host), result, opts.json);
}

/**
 * OPR.0.4.6.MH4 C1 — cross-host send over http, CLI-DIRECT to the remote
 * daemon's shipped POST /api/transport/send (zero daemon-side changes).
 * Wrap parity BY CONSTRUCTION: the body is built exactly as the LOCAL path
 * builds it (same wrapSendBody call, same fields, plus `fromAnotherHost`),
 * so the remote daemon receives what its own local CLI would post.
 * `actorSession` is the local sender verbatim — honest provenance; unknown
 * on the remote it degrades to the shipped non-blocking advisory, never a
 * refusal. `--verify` prints the REMOTE route's verified/outcome verbatim
 * (remote-authoritative, never
 * locally synthesized). Deadline: SEND_RESPONSE_TIMEOUT_MS, plus waitForIdleMs
 * when --wait-for-idle. A send that may have arrived reads as unconfirmed.
 *
 * Auth posture (named, v0): runRemoteHttpOp presents the REGISTRY bearer
 * WHEN ONE IS CONFIGURED; for a URL-only anonymous host the Authorization
 * header is omitted entirely (optional-bearer, a0c17305).
 * /api/transport/* is gated by the remote's TERMINAL bearer class. Default
 * (null) + tailnet binds = pass-through by design; a remote enforcing a
 * DIFFERENT terminal bearer surfaces as the structured permission-gate step
 * (never a hang, never silent). Remedy documented in cli-reference.md.
 */
/** The remote seat's usage-limit notice, as a local send prints it: its agent isn't expected to read the text before
 *  the stated reset. */
function printRemoteUsageLimit(data: Record<string, unknown>, write: (line: string) => void): void {
  const notice = (data["usageLimit"] as { notice?: unknown } | undefined)?.notice;
  if (typeof notice === "string") write(`Notice: ${notice}`);
}

async function runHttpHostSend(
  host: HttpHostEntry,
  session: string,
  text: string,
  opts: { verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; typeWithoutChecking?: boolean; reason?: string; urgent?: boolean; from?: string; json?: boolean },
  deps: SendDeps,
  waitForIdleMs?: number,
  hint?: string,
  selfHostId?: string,
  seatSender: string | undefined = undefined,
): Promise<void> {
  // P21 I4: cross-host send — the origin is the LOCAL seat env (this daemon's authenticated context per
  // rail 2), never a caller --from string. The remote renders From: = env; --from is deprecated + ignored.
  const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
  // ROOT INVARIANT: host identity is added HERE, at the cross-host forwarding boundary — the
  // origin triple is constructed once for the remote render; local sends never carry it.
  const originSender =
    senderSession && selfHostId && senderSession.split("@").length === 2
      ? `${senderSession}@${selfHostId}`
      : senderSession;
  const raw = Boolean(opts.raw || opts.dangerouslyInteract);
  const outboundText = raw ? text : wrapSendBody(originSender, session, text, { stampISO: new Date().toISOString(), senderIssuedConversation: isIssuedConversationSender(senderSession) });

  const result = await runRemoteHttpOp(host.id, "POST", "/api/transport/send", {
    session, text: outboundText, exactText: raw ? undefined : text, verify: opts.verify, force: opts.force, waitForIdleMs,
    dangerouslyInteract: opts.dangerouslyInteract, typeWithoutChecking: opts.typeWithoutChecking, reason: opts.reason, actorSession: senderSession ?? null,
    ...(opts.urgent ? { urgent: true } : {}),
    ...(raw ? { raw: true } : {}),
    // The caller's conversation is on this host, not the remote's: an unsigned send's receipt there offers no queue create.
    fromAnotherHost: true,
  }, deps, { timeoutMs: (waitForIdleMs ?? 0) + SEND_RESPONSE_TIMEOUT_MS });

  // A send that may have reached the remote is unconfirmed, not unreachable: it may have been delivered, and a
  // resend without checking risks a duplicate.
  const unconfirmed = !result.ok && result.outcomeUnknown === true;
  const shown = unconfirmed ? { ...result, failedStep: "remote-outcome-unknown" as const } : result;
  const unconfirmedGuidance = {
    consequence: "Delivery UNCONFIRMED — the remote daemon may have received and delivered the message.",
    action: `Check the target before any resend: rig capture ${session} --host ${host.id}. ${UNCONFIRMED_SEND_GUIDANCE}`,
  };

  const remoteData = (result.data ?? {}) as Record<string, unknown>;
  const native = remoteData["runnerReceipt"] as NativeSendReceipt | undefined;
  if (native && (nativeEffectUnknown(native) || native.stage === "rejected")) process.exitCode = 1;
  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
      result: native ? { ...shown, data: { ...remoteData, verified: false } } : shown,
      ...(unconfirmed ? { error: { fact: result.error, ...unconfirmedGuidance } } : {}),
      // S3 wave-1 fix (r2 F2): the origin host cannot run the pane-effect
      // check on a remote seat — say so, never imply effect verification.
      ...(opts.verify ? { effectCheck: { checked: false, why: "cross-host http — the pane-effect check does not run cross-host" } } : {}),
      ...(!result.ok && hint ? { hint } : {}),
    }));
    // The remote's HTTP answer succeeded either way (result.ok); recorded and held sends weren't delivered, so they exit 1.
    const outcome = (result.data as Record<string, unknown> | undefined)?.["outcome"];
    if (!result.ok || outcome === "recorded" || outcome === "retained") process.exitCode = 1;
    return;
  }

  printExistingInput((result.data as Record<string, unknown> | undefined)?.["existingInput"], console.error);
  printDestinationStatus((result.data ?? {}) as Record<string, unknown>, console.error);
  if (native) {
    console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
    printNativeSend(remoteData, session, false, Boolean(opts.verify));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (!result.ok) {
    emitRemoteHttpFailure(host.id, hostDisplayTarget(host), shown, false, hint);
    if (unconfirmed) {
      console.error(`  ${unconfirmedGuidance.consequence}`);
      console.error(`  ${unconfirmedGuidance.action}`);
    }
    // A failed or uncertain send whose text may have reached the input carries the record too, as a local failure prints it.
    printRemoteUsageLimit(remoteData, console.error);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  const data = (result.data ?? {}) as Record<string, unknown>;
  if (printRecordedSend(data, session, false, hint)) return;
  if (data["outcome"] === "retained") {
    console.log(`Retained for ${session}; not delivered. ${data["warning"] ?? ""}`);
    process.exitCode = 1; // held on the remote, as a local held send exits
    return;
  }
  if (data["outcome"] === "queued") {
    console.log(keptAsQueueRowLine(session, data));
    return;
  }
  console.log(submissionReceipt(session, data["submission"]));
  if (data["envelopeOmitted"]) console.log(exactTextNote(session));
  printRemoteUsageLimit(data, console.log);
  const advisory = data["warning"] as string | undefined;
  if (advisory) {
    console.log(`Advisory: ${advisory}`);
  }
  if (opts.verify) {
    // The REMOTE route's verdict, verbatim — mirrors the local render so
    // scripts grepping `Verified:` behave identically across hosts.
    const verified = data["verified"] as boolean | undefined;
    console.log(`Verified: ${verified ? "yes" : "no"}`);
    const outcome = data["outcome"] as string | undefined;
    if (outcome === "delivered") {
      // The remote daemon's own word: a send its agent reported taking says so, as the local line does.
      console.log(data["submission"] === "reported"
        ? "Delivery: delivered (the agent reported taking it)"
        : "Delivery: delivered (message landed; render confirmed)");
    } else if (outcome === "rendered-unconfirmed") {
      console.log(`Delivery: rendered-unconfirmed (landed; pane re-render not confirmed - confirm with: rig capture ${session})`);
    }
    // S3 wave-1 fix (r2 F2): honest cross-host limit — the verdict above is
    // the REMOTE transport's; the pane-effect check does not run cross-host.
    console.log("Effect: UNCHECKED — the pane-effect check does not run cross-host; the verdict above is transport-level only.");
  }
}

function printDestinationStatus(data: Record<string, unknown>, print: (line: string) => void): void {
  const status = data["destinationStatus"] as { message?: unknown } | undefined;
  if (typeof status?.message === "string") print(`Destination status: ${status.message}`);
}

interface NativeSendReceipt {
  requestId?: string; stage?: string; reconciliation?: string; erasedAt?: string; result?: { submissionUnknown?: boolean };
}

function nativeEffectUnknown(receipt: NativeSendReceipt): boolean {
  return !!(receipt.reconciliation || receipt.erasedAt || receipt.result?.submissionUnknown);
}

function printNativeSend(data: Record<string, unknown>, session: string, json: boolean, verify: boolean): boolean {
  const receipt = data["runnerReceipt"] as NativeSendReceipt | undefined;
  if (!receipt) return false;
  const unknown = nativeEffectUnknown(receipt);
  if (json) console.log(JSON.stringify({ ...data, verified: false }));
  else {
    console.log(`Native input receipt for ${session}: ${unknown ? "effect unknown" : receipt.stage ?? "unavailable"}; request ${receipt.requestId ?? "unknown"}`);
    if (verify) console.log("Verified: no (native receipt)");
  }
  if (unknown || receipt.stage === "rejected") process.exitCode = 1;
  return true;
}

/** The daemon found no terminal to type into (no seat or rig by that name, an archived rig, a hosted member, a conversation
 *  that reads the queue, or a status it couldn't read; the Destination status line says which). The message reached no
 *  terminal and is kept only in the outbox, so it exits 1, as a refusal does, with or without --verify. The target's
 *  near-miss host hint rides it, as it rides the other failures. */
function printRecordedSend(data: Record<string, unknown>, session: string, json: boolean, hint?: string): boolean {
  if (data["outcome"] !== "recorded") return false;
  console.log(json ? JSON.stringify(data) : `Recorded, not delivered to ${session}. ${String(data["warning"] ?? "")}`);
  if (!json && hint) console.error(`hint: ${hint}`);
  process.exitCode = 1;
  return true;
}

/** Print transient caller evidence only. JSON escaping prevents pane control bytes from acting on this terminal. */
function printExistingInput(raw: unknown, print: (line: string) => void): void {
  if (!raw || typeof raw !== "object") return;
  const input = raw as { classification?: string; rows?: string[]; suggestionRows?: string[]; cursor?: unknown; fullContentsVisible?: boolean; reason?: string };
  const label = input.classification === "typed_or_pasted" ? "typed or pasted; author unknown"
    : input.classification === "suggestion_only" ? "suggestion only; no typed input observed" : input.classification;
  print(`Existing input: ${label}`);
  if (input.rows?.some(row => row.length)) print(`Visible input rows: ${JSON.stringify(input.rows)}`);
  if (input.suggestionRows?.length) print(`Suggestion rows (display only): ${JSON.stringify(input.suggestionRows)}`);
  if (input.cursor) print(`Cursor and dimensions: ${JSON.stringify(input.cursor)}`);
  if (!input.fullContentsVisible) print(`Full contents unavailable${input.reason ? ` (${input.reason})` : ""}; not evidence of empty input.`);
}

function submissionReceipt(session: string, submission: unknown, confirmed = `Sent to ${session}`): string {
  return submission === "unconfirmed"
    ? `Typed into ${session}, unconfirmed: OpenRig couldn't confirm the agent took it.` : confirmed;
}

// OPR.0.4.3.30 — fan-out send (`--to` / `--pod` / `--rig`). Reuses the DAEMON's broadcast
// machinery (resolve → per-seat send loop → per-recipient results) via /api/transport/broadcast.
// The message is sent BARE; the daemon wraps each recipient in its own From/To envelope
// (envelopeSender). Ruling 03c35295: the daemon now renders the SCALE on the To line —
// a `--to` multi-send shows the FULL recipient list (WHO got it), a `--rig`/`--pod` shows the
// broadcast scale — plus a Sent stamp, so a recipient tells DM from broadcast header-alone.
// --raw / --dangerously-interact send exact text with NO envelope (envelopeSender omitted).
// Each recipient is guarded INDEPENDENTLY server-side; one refusal never aborts the set.
async function runFanOutSend(params: {
  toList: string[] | undefined;
  pod: string | undefined;
  rig: string | undefined;
  message: string;
  // ba41fea2 — `from` was omitted here while the caller already forwarded it
  // at runtime, so an explicit --from was silently dropped on fan-out only
  // (single-seat + both cross-host paths always honored it).
  opts: { verify?: boolean; force?: boolean; raw?: boolean; dangerouslyInteract?: boolean; typeWithoutChecking?: boolean; reason?: string; urgent?: boolean; from?: string; json?: boolean };
  deps: SendDeps;
  /** P18: the seat identity resolved from the seat env, or `undefined` when unresolvable (env-less send
   *  DELIVERS with the `<unknown sender>` marker + null actorSession — no refusal). */
  seatSender: string | undefined;
}): Promise<void> {
  const { toList, pod, rig, message, opts, deps, seatSender } = params;

  // The same advisory-probe/transport-authoritative contract
  // as the single-seat path, including ff13bcdf's lazy probe (see
  // resolveLocalDaemonUrl).
  const client = deps.clientFactory(await resolveLocalDaemonUrl(deps));
  // P21 I4: the fan-out From: (specimen-5's forged surface, rendered into every recipient's terminal) is
  // DERIVED daemon-side from the transport header — the body envelopeSender is now only the enveloped
  // MARKER (its presence, not its value). So the origin is the seat env, never --from (deprecated +
  // ignored). Env == the stamped X-OpenRig-Session, so the body actor matches the derived actor.
  const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
  const raw = Boolean(opts.raw || opts.dangerouslyInteract);

  const body: Record<string, unknown> = {
    text: message,
    verify: opts.verify,
    force: opts.force,
    dangerouslyInteract: opts.dangerouslyInteract, typeWithoutChecking: opts.typeWithoutChecking,
    reason: opts.reason,
    actorSession: senderSession ?? null,
    ...(opts.urgent ? { urgent: true } : {}),
  };
  if (toList) body.sessions = toList;
  else if (pod) body.pod = pod;
  else if (rig) body.rig = rig;
  // Per-recipient envelope daemon-side unless raw/danger. The marker's PRESENCE (not its value) signals
  // the enveloped fan-out so the daemon derives From: from the transport header; its VALUE is ignored
  // daemon-side (I4). P18: fall open to the `<unknown sender>` marker when the seat is unresolvable so the
  // marker is ALWAYS present — an env-less fan-out still carries the anti-storm scale header (no
  // session-less storm), delivered-and-labelled rather than refused.
  if (!raw) {
    body.envelopeSender = senderSession ?? SENDER_FALLBACK;
  }

  let res: { status: number; data: Record<string, unknown> };
  try {
    res = await client.post<Record<string, unknown>>("/api/transport/broadcast", body, transportRequestOptions());
  } catch (err) {
    if (err instanceof DaemonConnectionError) {
      // 1b45cf21 — same helper as single-seat, so the remediation is
      // byte-identical across both local paths by construction (including the
      // --json envelope, threaded identically).
      printTransportFailure(err, { json: opts.json });
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  // S3 wave-1 fix (r2 F2): per-recipient effect classification BEFORE output
  // encoding — a fan-out with --verify verifies each delivered recipient by
  // pane effect (the daemon wraps per recipient, so the guarded submit's
  // expected text is the bare payload, which the wrapped render contains).
  let effects: Array<{ sessionName: string; effect: EffectCheck }> | undefined;
  if (opts.verify && res.status < 400) {
    effects = [];
    const okRecipients = ((res.data["results"] as Array<{ sessionName: string; ok: boolean; outcome?: string; runnerReceipt?: NativeSendReceipt; promptInteraction?: unknown; submission?: unknown; verified?: unknown }> | undefined) ?? []).filter((r) => r.ok && r.outcome !== "retained" && !r.runnerReceipt && r.sessionName);
    for (const r of okRecipients) {
      effects.push({ sessionName: r.sessionName, effect: await classifyDeliveryEffect(client, r.sessionName, stagedIdentityFor(message, message), undefined, r.promptInteraction, opts.dangerouslyInteract, r.submission, r.verified) });
    }
  }
  const effectBySeat = new Map((effects ?? []).map((e) => [e.sessionName, e.effect]));
  const unresolvedCount = (effects ?? []).filter((e) => effectUnresolved(e.effect)).length;
  const unconfirmedCount = (effects ?? []).filter((e) => effectSubmissionUnconfirmed(e.effect)).length;

  if (opts.json) {
    // Round-2 F1: ONE verdict per recipient — a staged-unresolved recipient's
    // row is not a delivery claim in any encoding.
    const rawResults = (res.data["results"] as Array<{ sessionName: string; ok: boolean; outcome?: string; sent?: boolean; runnerReceipt?: NativeSendReceipt }> | undefined) ?? [];
    const encodedResults = rawResults.map((r) =>
      effectUnresolved(effectBySeat.get(r.sessionName))
        ? { ...r, ok: false, verified: false, outcome: effectSubmissionUnconfirmed(effectBySeat.get(r.sessionName)) ? "submission-unconfirmed" : "staged-not-consumed", error: effectSubmissionUnconfirmed(effectBySeat.get(r.sessionName)) ? "delivery unconfirmed; inspect the recipient after the guarded submit attempt" : "staged, not consumed (pane effect); the one guarded submit did not clear it" }
        : r
    );
    // Round-3 (r2 row 00fb3a68): the machine-readable AGGREGATE derives from
    // the classified encoded outcomes, never the raw transport counts — a
    // staged-unresolved recipient is not sent/delivered in any field.
    const encodedSent = encodedResults.filter((r) => r.ok && (r.runnerReceipt ? r.sent === true : r.outcome !== "retained")).length;
    console.log(JSON.stringify(effects
      ? { ...res.data, results: encodedResults, sent: encodedSent, failed: encodedResults.filter(r => !r.ok).length, retained: encodedResults.filter(r => r.outcome === "retained").length, effectChecks: effects }
      : res.data));
    if (res.status >= 400 || (res.data["indeterminateNative"] as number) > 0 || rawResults.some((r) => !r.ok || r.runnerReceipt && nativeEffectUnknown(r.runnerReceipt))) process.exitCode = 1;
    if (unresolvedCount > 0 || anyHeld(rawResults)) process.exitCode = 1;
    return;
  }

  if (res.status >= 400) {
    const error = res.data["error"] as string | undefined;
    console.error(error ?? `Send failed (HTTP ${res.status})`);
    process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }

  const data = res.data;
  const results = (data["results"] as Array<{ sessionName: string; ok: boolean; error?: string; submission?: string; outcome?: string; runnerReceipt?: NativeSendReceipt; envelopeOmitted?: boolean; managedCompaction?: { notice?: unknown }; usageLimit?: { notice?: unknown }; inputRequest?: { notice?: unknown }; existingInput?: unknown; warning?: string }>) ?? [];
  // Context beside a recipient's own result: its own advisory (such as unreadable input), and whether
  // it was in a managed compaction or restore when the send ran.
  const printNotice = (r: (typeof results)[number]) => {
    if (r.warning) console.log(`${r.sessionName}: Advisory: ${r.warning}`);
    if (typeof r.managedCompaction?.notice === "string") console.log(`Notice: ${r.managedCompaction.notice}`);
    if (typeof r.usageLimit?.notice === "string") console.log(`Notice: ${r.usageLimit.notice}`);
    if (typeof r.inputRequest?.notice === "string") console.log(`Notice: ${r.inputRequest.notice}`);
  };
  // Round-2 F1 (desk-binding): ONE verdict line per recipient. A
  // staged-unresolved recipient gets its staged verdict INSTEAD of "sent" —
  // the false delivery claim is suppressed entirely, not qualified.
  let typedUnconfirmedCount = 0;
  for (const r of results) {
    printExistingInput(r.existingInput, line => console.error(`${r.sessionName}: ${line}`));
    if (r.outcome === "retained") { console.log(`${r.sessionName}: retained, not delivered; inspect with rig seat held-messages`); printNotice(r); continue; }
    if (printNativeSend(r as unknown as Record<string, unknown>, r.sessionName, false, Boolean(opts.verify))) { printNotice(r); continue; }
    if (!r.ok) {
      console.log(`${r.sessionName}: FAILED — ${r.error ?? "unknown error"}`);
      printNotice(r);
      continue;
    }
    const ec = effectBySeat.get(r.sessionName);
    if (ec && ec.checked && ec.state === "staged") {
      if (ec.remedy === "submitted-cleared") {
        console.log(`${r.sessionName}: sent — staged at the prompt, cleared by one guarded Enter (consumed)`);
      } else if (effectSubmissionUnconfirmed(ec)) {
        console.log(`${r.sessionName}: ${effectHumanLines(ec, r.sessionName)[0]}`);
      } else {
        console.log(`${r.sessionName}: staged, not consumed — ${effectHumanLines(ec, r.sessionName).slice(-1)[0]}`);
      }
    } else {
      const detail = ec && !ec.checked ? ` (effect UNCHECKED: ${ec.why} — transport verdict only)` : "";
      console.log(submissionReceipt(r.sessionName, r.submission, `${r.sessionName}: sent`) + detail);
      // The same note a single send prints for a recipient whose own report settled it, so its "sent" isn't read as screen-checked.
      if (ec?.checked && ec.state === "agent-reported") for (const line of effectHumanLines(ec, r.sessionName)) console.log(line);
      if (r.envelopeOmitted) console.log(exactTextNote(r.sessionName));
      if (r.submission === "unconfirmed") typedUnconfirmedCount++;
    }
    printNotice(r);
  }
  // Neither a staged-unresolved recipient nor an unconfirmed typed submission is confirmed delivery.
  const deliveredCount = Math.max(0, ((data["sent"] as number) ?? 0) - unresolvedCount - typedUnconfirmedCount);
  const reportedUnconfirmedCount = unconfirmedCount + typedUnconfirmedCount;
  console.log(`${deliveredCount}/${data["total"]} delivered${unresolvedCount - unconfirmedCount > 0 ? `, ${unresolvedCount - unconfirmedCount} staged-not-consumed` : ""}${reportedUnconfirmedCount > 0 ? `, ${reportedUnconfirmedCount} submission-unconfirmed` : ""}${heldSuffix(results)}${data["pendingNative"] ? `; ${data["pendingNative"]} native pending` : ""}${data["indeterminateNative"] ? `; ${data["indeterminateNative"]} native effect unknown` : ""}`);
  // S2 (OPR.0.5.4.3): surface additive advisories (e.g. the unknown-sender
  // sign-it notice) — an env-less operator must see it, not "sent" lines alone.
  const fanoutAdvisory = data["warning"] as string | undefined;
  if (fanoutAdvisory) {
    console.log(`Advisory: ${fanoutAdvisory}`);
  }
  if (unresolvedCount > 0 || anyHeld(results)) process.exitCode = 1;
  if ((data["failed"] as number) > 0 || (data["indeterminateNative"] as number) > 0 || results.some((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

/** The summary's held count, when any target was held: held work is retained, not delivered and not failed. */
export function heldSuffix(results: Array<{ outcome?: string }>): string {
  const held = results.filter((r) => r.outcome === "retained").length;
  return held > 0 ? `, ${held} held` : "";
}

/** Whether any target was held. A held one wasn't delivered, so it makes `rig send` to several seats and `rig broadcast` exit
 *  1, as a held single send does; it still counts as held (heldSuffix), not as delivered or failed, and the other targets'
 *  sends stand. */
export function anyHeld(results: ReadonlyArray<{ outcome?: string }>): boolean {
  return results.some((r) => r.outcome === "retained");
}

function parseWaitForIdleMs(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.ceil(seconds * 1000);
}

function transportRequestOptions(waitForIdleMs?: number): { timeoutMs: number; headers?: Record<string, string> } {
  const headers = terminalAuthHeaders();
  const hasHeaders = Object.keys(headers).length > 0;
  return {
    timeoutMs: (waitForIdleMs ?? 0) + SEND_RESPONSE_TIMEOUT_MS,
    ...(hasHeaders ? { headers } : {}),
  };
}

/** B8-2 test seam: the transport-failure renderer, exported for the honesty pins. */
export function printTransportFailureForTest(err: DaemonConnectionError, opts?: { json?: boolean }): void {
  printTransportFailure(err, opts);
}
