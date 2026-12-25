// Seats that need attention, named where a command shows or reports them, so a held seat doesn't read as a view or
// kernel that failed for no reason (D#52). This reads the daemon's own attention flag and recorded reason from the
// node route `rig ps --nodes` uses; it detects nothing itself. A check that couldn't be made is reported as unknown,
// never as "nothing needs attention".

import type { DaemonClient } from "./client.js";
import { attentionReason, providerFailureReason, questionReason, servesQuestion, type NodeEntry } from "./commands/ps.js";

export interface SeatAttention {
  seat: string;
  reason: string;
  /** The daemon serves a live question for this seat (needs-input). Otherwise the
   *  flag is broader: a failed or gated startup, a recorded error, a held message or a missing required file. */
  waitingOnPerson: boolean;
}

export interface AttentionCheck {
  attention: SeatAttention[];
  /** Seats whose attention couldn't be read, and why. */
  unknown: Array<{ seat: string; why: string }>;
  /** Present when the kernel started Claude while its sign-in check couldn't decide (the daemon's sign_in_unconfirmed). */
  signIn?: KernelSignIn;
}

/** What OpenRig can tell about the sign-in of a kernel's Claude seats when the daemon couldn't confirm it. A seat with a recorded
 *  sign-in failure is in `attention`, and one whose evidence couldn't be read is in `unknown`. A started seat, a typed prompt or a
 *  missing attention flag never counts as signed in. */
export interface KernelSignIn {
  /** The daemon's reason the sign-in wasn't confirmed. */
  note: string;
  /** Every Claude seat the kernel lists (of the seats checked, when the check read the kernel's status itself). */
  seats: string[];
  /** Claude seats whose latest turn finished: Claude answered them, so their sign-in works. Sorted only when the caller passed the
   *  kernel's sign-in (rig status, rig start, rig daemon start); otherwise empty. */
  confirmed: string[];
  /** Claude seats with neither a finished turn nor a recorded sign-in failure: OpenRig can't tell. Sorted as `confirmed` is. */
  unconfirmed: string[];
  /** Claude seats (also in `attention`) whose current served activity is a Claude authentication failure, or whose resumed
   *  conversation's latest reply is Claude's login refusal: the seats the fresh launch is for. A question, a held message, a billing
   *  failure or a startup error isn't one. */
  signedOut: string[];
}

/** The daemon's report, in a restored seat's recorded error, that its resumed Claude conversation's latest reply is Claude's login
 *  refusal: the sentence that names it, with Claude's quoted refusal. The rest of that error says to run /login in the seat. */
const RESUMED_LOGIN_REFUSAL = /The resumed Claude conversation's latest reply is Claude's login refusal(?: \("[^"]*"\))?/;

/** Why the seat's Claude sign-in failed: a current Claude authentication failure the daemon serves as its activity (a StopFailure it
 *  still counts, not stale), or a resumed conversation whose latest reply is Claude's login refusal, with no finished turn since.
 *  null for anything else. */
function claudeSignInFailure(node: NodeEntry): string | null {
  if (node.runtime !== "claude-code") return null;
  const served = providerFailureReason(node);
  if (served?.split(" ")[0] === "provider_auth_error") return served;
  return finishedClaudeTurn(node) ? null : node.latestError?.match(RESUMED_LOGIN_REFUSAL)?.[0] ?? null;
}

function claudeSignInFailed(node: NodeEntry): boolean {
  return claudeSignInFailure(node) !== null;
}

/** #5275: the kernel's Claude sign-in, when its status says the daemon couldn't confirm it: the daemon's note and the kernel's
 *  Claude seats. null when it was confirmed or the status couldn't be read, so every seat keeps its recorded guidance. */
async function readKernelSignIn(client: DaemonClient, options?: Parameters<DaemonClient["get"]>[1]):
  Promise<{ note: string; claudeSeats: Set<string> } | null> {
  try {
    const res = await client.get<{ agents?: Array<{ session_name?: string; runtime?: string }>; sign_in_unconfirmed?: string }>(
      "/api/kernel/status", options);
    const note = res.status < 400 && typeof res.data?.sign_in_unconfirmed === "string" ? res.data.sign_in_unconfirmed : "";
    if (!note) return null;
    return { note, claudeSeats: new Set((res.data?.agents ?? []).flatMap(agent =>
      agent.runtime === "claude-code" && agent.session_name ? [agent.session_name] : [])) };
  } catch {
    return null;
  }
}

/** A checked seat the sign-in rule could apply to: a Claude seat whose sign-in failed, with no live question. */
function signInFailureCandidate(node: NodeEntry): boolean {
  return !!node.canonicalSessionName && node.needsAttention === true && !servesQuestion(node) && claudeSignInFailed(node);
}

/** Every Claude seat in the kernel has answered a turn, so its sign-in works despite the daemon's unconfirmed check. */
export function kernelSignInConfirmed(signIn: KernelSignIn | undefined): boolean {
  return !!signIn && signIn.seats.length > 0 && signIn.seats.every(seat => signIn.confirmed.includes(seat));
}

/** The seat finished a Claude turn (Stop) that no later sign-in failure followed: Claude answered it. A turn that fails to sign in
 *  ends in StopFailure instead (Claude Code hooks reference), so a Stop is evidence the seat's sign-in works. The daemon serves it
 *  as finishedTurnAt, which holds while the seat idles; the served activity's own fresh Stop counts too, for a daemon that
 *  doesn't serve it. */
function finishedClaudeTurn(node: NodeEntry): boolean {
  if (node.runtime !== "claude-code") return false;
  if (typeof node.finishedTurnAt === "string" && node.finishedTurnAt) return true;
  const activity = node.agentActivity;
  return activity?.evidenceSource === "runtime_hook" && activity.rawEvent === "Stop" && activity.stale !== true && activity.fallback !== true;
}

function failure(res: { status: number; data?: unknown }): string {
  const error = (res.data as { error?: unknown } | null | undefined)?.error;
  return `HTTP ${res.status}${typeof error === "string" && error ? `: ${error}` : ""}`;
}

/** The given local seats (session names, `member@rig`) checked against the daemon's node inventory. A rig whose read
 *  fails leaves its seats unknown and keeps the other rigs' answers. With `signIn`, each of its seats that needs no attention is
 *  sorted into confirmed (it finished a turn) or unconfirmed. */
export async function checkSeatAttention(client: DaemonClient, seats: readonly string[],
  signIn?: { note: string; seats: readonly string[] } | null): Promise<AttentionCheck> {
  const check: AttentionCheck = { attention: [], unknown: [],
    ...(signIn ? { signIn: { note: signIn.note, seats: [...signIn.seats], confirmed: [], unconfirmed: [], signedOut: [] } } : {}) };
  // #5275: a caller that didn't pass the kernel's sign-in (rig terminal open, say) gets the same rule for a kernel seat whose sign-in
  // failed. The kernel's status is read once, and only when a checked seat could be one. `null` says the caller read it: confirmed.
  let kernelRead = signIn !== undefined;
  const byRig = new Map<string, Set<string>>();
  for (const seat of seats) {
    const at = seat.indexOf("@");
    if (at <= 0 || at === seat.length - 1) { check.unknown.push({ seat, why: "not a seat@rig name" }); continue; }
    const rig = seat.slice(at + 1);
    if (!byRig.has(rig)) byRig.set(rig, new Set());
    byRig.get(rig)!.add(seat);
  }
  if (byRig.size === 0) return check;
  const unknownAll = (why: string) => { for (const wanted of byRig.values()) for (const seat of wanted) check.unknown.push({ seat, why }); };
  let rigs: Array<{ rigId: string; rigName?: string; name?: string }>;
  try {
    const res = await client.get<Array<{ rigId: string; rigName?: string; name?: string }>>("/api/ps");
    if (res.status >= 400 || !Array.isArray(res.data)) { unknownAll(`the rig list couldn't be read (${failure(res)})`); return check; }
    rigs = res.data;
  } catch (err) {
    unknownAll(`the rig list couldn't be read (${err instanceof Error ? err.message : String(err)})`);
    return check;
  }
  for (const [rigName, wanted] of byRig) {
    const matches = rigs.filter(rig => (rig.rigName ?? rig.name) === rigName);
    if (matches.length === 0) { for (const seat of wanted) check.unknown.push({ seat, why: `no rig named ${rigName} on this daemon` }); continue; }
    const found = new Set<string>();
    const failures: string[] = [];
    for (const rig of matches) {
      let nodes: NodeEntry[];
      try {
        const res = await client.get<NodeEntry[]>(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes`);
        if (res.status >= 400 || !Array.isArray(res.data)) { failures.push(`${rigName}'s seats couldn't be read (${failure(res)})`); continue; }
        nodes = res.data;
      } catch (err) {
        failures.push(`${rigName}'s seats couldn't be read (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      if (!kernelRead && nodes.some(node => wanted.has(node.canonicalSessionName ?? "") && signInFailureCandidate(node))) {
        kernelRead = true;
        const kernel = await readKernelSignIn(client);
        if (kernel) check.signIn = { note: kernel.note, seats: seats.filter(seat => kernel.claudeSeats.has(seat)), confirmed: [], unconfirmed: [], signedOut: [] };
      }
      for (const node of nodes) {
        const seat = node.canonicalSessionName;
        if (!seat || !wanted.has(seat) || found.has(seat)) continue;
        found.add(seat);
        if (node.needsAttention === undefined) { check.unknown.push({ seat, why: "the daemon served no attention evidence for it" }); continue; }
        if (!node.needsAttention) {
          if (signIn && check.signIn?.seats.includes(seat)) (finishedClaudeTurn(node) ? check.signIn.confirmed : check.signIn.unconfirmed).push(seat);
          continue;
        }
        const question = servesQuestion(node);
        // A live question names its own reason. An older recorded error would describe something else.
        // #5275: while the kernel's sign-in is unconfirmed, a Claude seat whose sign-in failed (its turn, or its resumed conversation's
        // latest reply) gets one recovery, the fresh launch (attentionLines). Its reason is that failure, not a recorded error that says
        // to continue the seat or run /login in it: its old terminal never gets a token exported in the shell's startup files since.
        // Every other seat keeps its own reason and advice.
        const signedOut = !question && !!check.signIn?.seats.includes(seat) && claudeSignInFailed(node);
        check.attention.push({ seat, reason: question ? questionReason(node) ?? "reason unavailable"
          : signedOut ? claudeSignInFailure(node)! : attentionReason(node), waitingOnPerson: question });
        if (signedOut) check.signIn!.signedOut.push(seat);
      }
    }
    for (const seat of wanted) {
      if (!found.has(seat)) check.unknown.push({ seat, why: failures[0] ?? `not in ${rigName}'s seats on this daemon` });
    }
  }
  return check;
}

/** The kernel's seats that aren't ready, checked the same way. When the kernel started Claude with its sign-in unconfirmed, a
 *  stored "ready" says only that a seat started, so every Claude seat is checked and its sign-in reported (`signIn`). */
export async function checkKernelAttention(client: DaemonClient): Promise<AttentionCheck> {
  try {
    const res = await client.get<{ agents?: Array<{ session_name?: string; runtime?: string; startup_status?: string; down?: boolean }>;
      sign_in_unconfirmed?: string }>("/api/kernel/status");
    if (res.status >= 400) return { attention: [], unknown: [{ seat: "kernel", why: `the kernel status couldn't be read (${failure(res)})` }] };
    const agents = res.data?.agents ?? [];
    const named = (list: typeof agents) => list.flatMap(agent => agent.session_name ? [agent.session_name] : []);
    const unready = named(agents.filter(agent => agent.startup_status !== "ready" || agent.down));
    const note = typeof res.data?.sign_in_unconfirmed === "string" && res.data.sign_in_unconfirmed ? res.data.sign_in_unconfirmed : null;
    const signIn = note ? { note, seats: named(agents.filter(agent => agent.runtime === "claude-code")) } : undefined;
    const seats = [...new Set([...unready, ...(signIn?.seats ?? [])])];
    return seats.length ? checkSeatAttention(client, seats, signIn ?? null)
      : { attention: [], unknown: [], ...(signIn ? { signIn: { ...signIn, confirmed: [], unconfirmed: [], signedOut: [] } } : {}) };
  } catch (err) {
    return { attention: [], unknown: [{ seat: "kernel", why: `the kernel status couldn't be read (${err instanceof Error ? err.message : String(err)})` }] };
  }
}

/** #5275: what to do about Claude seats whose sign-in failed while the kernel's sign-in is unconfirmed. They keep their first
 *  terminal through rig seat continue, rig seat restart and a daemon restart, so a token exported in the shell's startup files since
 *  never reaches them (what a stored login added since does there isn't claimed). A fresh launch opens a new terminal that reads
 *  either. */
export function signInRecoverySentence(seats: readonly string[]): string {
  const named = seats.length === 1 ? seats[0] : `${seats.slice(0, -1).join(", ")} and ${seats[seats.length - 1]}`;
  return `Claude sign-in failed for ${named}. Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start ${seats.length === 1 ? "it" : "each"} again in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep.`;
}

export function signInLaunchCommand(seat: string): string {
  return `rig seat launch ${seat} --fresh --stop --reason "Claude sign-in"`;
}

/** The kernel's startup error without its advice to continue these seats (the seats whose sign-in failed), so it doesn't
 *  contradict their one recovery, which the seat lines give. When no continue advice is left, the startup's note on what
 *  continuing would deliver goes too. Anything else in the error stays. */
export function withoutContinueAdvice(text: string, seats: readonly string[]): string {
  if (seats.length === 0) return text;
  const parts = text.split("; ").filter(part => !(part.includes("rig seat continue") && seats.some(seat => part.includes(seat))));
  const left = parts.some(part => part.includes("rig seat continue")) ? parts
    : parts.map(part => part.replace(/\s*Continuing delivers the whole startup again[^.]*\./, "")).filter(part => part.trim() !== "");
  return left.join("; ");
}

/** `rig ps`'s nodes, with each kernel Claude seat whose sign-in failed while the kernel's sign-in is unconfirmed showing that
 *  failure and its fresh launch in place of a recorded error that says to continue it, or to run /login in it (the rule
 *  checkSeatAttention applies). The kernel's status is read only when a listed seat could be one; an unreadable status leaves
 *  every seat as recorded. `host` names the registered host the nodes were read from, when it isn't this machine's daemon:
 *  `rig seat launch` acts on the daemon of the shell it runs in, so the recovery says to run it on that host. */
export async function withKernelSignInRecovery(client: DaemonClient, nodes: NodeEntry[],
  options?: Parameters<DaemonClient["get"]>[1], host?: string): Promise<{ nodes: NodeEntry[]; signedOut: Set<string> }> {
  const signedOut = new Set<string>();
  const candidate = (node: NodeEntry) => signInFailureCandidate(node)
    && (!!node.latestError?.includes("rig seat continue") || RESUMED_LOGIN_REFUSAL.test(node.latestError ?? ""));
  if (!nodes.some(candidate)) return { nodes, signedOut };
  const kernel = await readKernelSignIn(client, options);
  if (!kernel) return { nodes, signedOut };
  return {
    nodes: nodes.map(node => {
      const seat = node.canonicalSessionName;
      if (!seat || !candidate(node) || !kernel.claudeSeats.has(seat)) return node;
      signedOut.add(seat);
      return { ...node, latestError: `${claudeSignInFailure(node)}. ${signInRecoverySentence([seat])} `
        + `${host ? `On host ${host}, start it with` : "Start it with"}: ${signInLaunchCommand(seat)}` };
    }),
    signedOut,
  };
}

/** One line per seat that needs attention, then one line per reason a check couldn't be made. */
export function attentionLines(check: AttentionCheck, where: "tile" | "pane"): string[] {
  const lines = check.attention.map(({ seat, reason, waitingOnPerson }) => waitingOnPerson
    ? `${seat} is waiting on a person: ${reason}. Read it with: rig capture ${seat}. Only a prompt with no ask is answered in its ${where === "tile" ? "tile" : "terminal"}: if its ask (qitem-runner-permission-…) is in your queue, answer that with rig seat decide-permission instead.`
    : `${seat} needs attention: ${reason}. Look at it ${where === "tile" ? "in its tile " : ""}with: rig capture ${seat}`);
  for (const seat of check.signIn?.unconfirmed ?? []) {
    lines.push(`${seat}: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it ${where === "tile" ? "in its tile " : ""}with: rig capture ${seat}`);
  }
  for (const seat of check.signIn?.confirmed ?? []) lines.push(`${seat} finished a turn, so its Claude sign-in works.`);
  // #5275: the recovery for a seat that started without a login, and only for one whose turn failed on its sign-in. It keeps its
  // first terminal through rig seat continue, rig seat restart and a daemon restart, so a login added since never reaches it; a
  // fresh launch opens a new terminal that reads it. It also replaces the seat's conversation, so no other attention gets it.
  const signedOut = check.signIn?.signedOut ?? [];
  if (signedOut.length) {
    lines.push(signInRecoverySentence(signedOut));
    for (const seat of signedOut) lines.push(`  ${signInLaunchCommand(seat)}`);
  }
  const byWhy = new Map<string, string[]>();
  for (const { seat, why } of check.unknown) byWhy.set(why, [...(byWhy.get(why) ?? []), seat]);
  for (const [why, seats] of byWhy) {
    const named = seats.length > 5 ? `${seats.slice(0, 5).join(", ")} and ${seats.length - 5} more` : seats.join(", ");
    lines.push(`Couldn't check whether ${named} ${seats.length === 1 ? "needs" : "need"} attention: ${why}.`);
  }
  return lines;
}
