// Picking an app's agent (the app skills contract): the record (studio-app-skills.ts AppAgentStore), then the app's skills moved through the
// seats' managed loadouts (seat-skill-apply.ts reconcileAppSkills, then applySeatSkills for the router, a Codex seat's catalog and its send).
// The old seat loses them, the new one gets them; no pick, no skill. Every other skill a seat has is untouched.
import type Database from "better-sqlite3";
import { applySeatSkills, appSkillsForSeat, reconcileAppSkills, resolveSeat, type SeatRef, type SeatSkillApplyResult, type SeatSkillSender } from "./seat-skill-apply.js";
import { AppAgentStore, appAssignedTo, type AppAgent, type AppSkills } from "./studio-app-skills.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";

/** A seat by its rig and logical id (an app's record), at its latest session: null when it's gone or takes no skills. The seat is read from
 *  that rig's own node, never looked up again by its session name, which another rig may have taken since. */
export function seatOf(db: Database.Database, rigId: string, logicalId: string): SeatRef | null {
  const row = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId, n.runtime AS runtime, n.cwd AS cwd, s.session_name AS sessionName
    FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND n.logical_id = ? ORDER BY s.id DESC LIMIT 1`).get(rigId, logicalId) as
    { nodeId: string; rigId: string; logicalId: string; runtime: string | null; cwd: string | null; sessionName: string } | undefined;
  if (!row || (row.runtime !== "claude-code" && row.runtime !== "codex" && row.runtime !== "omp-tui")) return null;
  return { nodeId: row.nodeId, rigId: row.rigId, logicalId: row.logicalId, runtime: row.runtime, sessionName: row.sessionName, cwd: row.cwd ?? "." };
}

export interface AppAgentDeps {
  db: Database.Database;
  catalogRoot: string;
  /** The app's skills as installed now (studio-app-skills.ts appSkillsOf for this Studio's workspace). */
  appSkills: (appId: string) => AppSkills | null;
  /** A seat's running occupant (its generation), for the send. */
  occupantOf: (nodeId: string) => string | null;
  sender?: SeatSkillSender;
  /** A running Claude Code seat reads its plugin's skills at launch; `/reload-plugins` makes it read them now (measured on Claude Code
   *  2.1.356). Typed now or not at all, and only into an input box read as empty: the answer is whether it was taken. */
  reloadClaudePlugins?: (session: string) => Promise<boolean>;
  actorSession?: string;
  now?: () => Date;
}

export interface SeatMove {
  seat: string; runtime: string; disk: SeatSkillApplyResult["disk"]; delivery: SeatSkillApplyResult["delivery"];
  /** Whether the running agent has the change now: a Codex seat by its delivered catalog, a Claude seat by its plugin reload; false
   *  means it gets it when it next starts. */
  live: boolean;
}
export type SetAppAgentResult =
  | { ok: true; agent: AppAgent | null; before: AppAgent | null; removedFrom: SeatMove | null; givenTo: SeatMove | null; skills: string[];
      refused: AppSkills["refused"] }
  | { ok: false; status: 400 | 404 | 409; error: string; message: string };

/** The deps from the daemon's own parts: the skills catalog from settings, a seat's occupant from the registry, the send from the transport. */
export function appAgentDepsOf(d: {
  db: Database.Database; appSkills: (appId: string) => AppSkills | null;
  settingsStore?: { resolveOne(key: string): { value: unknown } };
  sessionRegistry: { currentOccupantTenure(nodeId: string): { generationUuid?: string | null } | null | undefined };
  sessionTransport?: { send(session: string, text: string, opts: Record<string, unknown>): Promise<unknown> };
}): AppAgentDeps {
  const transport = d.sessionTransport;
  return {
    db: d.db, appSkills: d.appSkills,
    catalogRoot: String(d.settingsStore?.resolveOne("skills.root").value ?? getDefaultOpenRigPath("skills")),
    occupantOf: (nodeId) => d.sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    ...(transport ? { sender: { send: (session: string, text: string, opts: Record<string, unknown>) => transport.send(session, text, { ...opts, reason: "app skills" }) } as unknown as SeatSkillSender } : {}),
    ...(transport ? { reloadClaudePlugins: async (session: string) => {
      // Typed only into an input box read as empty (preserveInput): a person's unsent words, or anything else there, are left as they
      // are and the reload waits for the agent's next start. Typed onto them, it went out with them as one message and never ran.
      const r = await transport.send(session, "/reload-plugins", { deliverNowOrNotAtAll: true, preserveInput: true, reason: "app skills" }) as { ok?: boolean; sent?: boolean; outcome?: string };
      // Taken unless refused (a draft, a box it can't read) or held without a key: a typed command often comes back with no outcome.
      return r?.ok === true && r.sent !== false && r.outcome !== "retained" && r.outcome !== "failed";
    } } : {}),
  };
}

// A seat's refresh gives it an app's skills only while the app's record names that seat: a copy left by a move or a clear goes.
const resolverFor = (deps: AppAgentDeps, seat: SeatRef) => {
  const here = appAssignedTo(deps.db, seat.rigId, seat.logicalId);
  return (appId: string) => (here(appId) ? deps.appSkills(appId)?.entries ?? null : []);
};

// One change at a time for each app: a pick (its record and every seat move) or a refresh ends before the next for that app begins, so a
// later pick never runs between an earlier one's moves.
const appTurns = new Map<string, Promise<unknown>>();
function oneAtATime<T>(appId: string, run: () => Promise<T>): Promise<T> {
  const next = (appTurns.get(appId) ?? Promise.resolve()).catch(() => {}).then(run);
  const held = next.catch(() => {});
  appTurns.set(appId, held);
  void held.then(() => { if (appTurns.get(appId) === held) appTurns.delete(appId); });
  return next;
}

async function refresh(deps: AppAgentDeps, seat: SeatRef, disk: SeatSkillApplyResult["disk"]): Promise<SeatMove> {
  const applied = await applySeatSkills({
    db: deps.db, seat, occupant: deps.occupantOf(seat.nodeId), catalogRoot: deps.catalogRoot, appSkills: resolverFor(deps, seat),
    ...(deps.sender ? { sender: deps.sender } : {}), ...(deps.actorSession ? { actorSession: deps.actorSession } : {}),
  });
  const occupant = deps.occupantOf(seat.nodeId);
  const d = applied.delivery;
  // A Codex seat has the list when it was typed and submitted: confirmed, or landed with its echo unconfirmed (the transport's
  // rendered-unconfirmed: text and Enter both went in). Held for a draft, refused or failed, it hasn't.
  const live = seat.runtime === "codex" ? (d.state === "sent" && (d.transportOutcome === "delivered" || d.transportOutcome === "rendered-unconfirmed")) || d.state === "already-delivered"
    : seat.runtime === "claude-code" && disk.ok && !!occupant && !!deps.reloadClaudePlugins
      ? await deps.reloadClaudePlugins(seat.sessionName).catch(() => false) : false;
  return { seat: seat.sessionName, runtime: seat.runtime, disk: disk.ok ? applied.disk : disk, delivery: applied.delivery, live };
}

/** Set (a session) or clear (null) an app's agent, and move its skills. Any admitted person may; `by` is attribution only. */
export async function setAppAgent(deps: AppAgentDeps, appId: string, session: string | null, by: string): Promise<SetAppAgentResult> {
  const skills = deps.appSkills(appId);
  if (!skills) return { ok: false, status: 404, error: "app_not_installed", message: `This Studio has no app ${appId}.` };
  let seat: SeatRef | null = null;
  if (session !== null) {
    const r = resolveSeat(deps.db, session);
    if (!r.ok) return { ok: false, status: r.unsupportedRuntime ? 409 : 404, error: r.unsupportedRuntime ? "unsupported_runtime" : "seat_not_found", message: r.error };
    seat = r.seat;
  }
  return oneAtATime(appId, async (): Promise<SetAppAgentResult> => {
    const store = new AppAgentStore(deps.db, deps.now);
    const was = store.get(appId);
    const same = !!was && !!seat && was.rigId === seat.rigId && was.logicalId === seat.logicalId;
    // The old seat loses the skills first, and the record moves only once it has: a copy it couldn't lose (a file changed there, which is
    // never deleted) keeps the record on it, so trying again once that's sorted out tries the old seat again.
    const old = was && !same ? seatOf(deps.db, was.rigId, was.logicalId) : null;
    const taken = old ? reconcileAppSkills(old, appId, [], deps.catalogRoot) : null;
    if (old && taken && !taken.ok) {
      return { ok: false, status: 409, error: "old_seat_not_cleared",
        message: `${appId}'s skills couldn't be taken from ${old.sessionName} (${taken.errors.join("; ")}), so its agent wasn't changed. Try again once that's fixed.` };
    }
    const before = store.set(appId, seat ? { rigId: seat.rigId, logicalId: seat.logicalId } : null, by);
    const removedFrom = old && taken ? await refresh(deps, old, taken) : null;
    // The agent as it is now, after those waits: a runtime switch in the meantime moved its storage, and its skills go to that one.
    let target = seat;
    if (session !== null) {
      const now = resolveSeat(deps.db, session);
      if (!now.ok) return { ok: false, status: now.unsupportedRuntime ? 409 : 404, error: "agent_changed",
        message: `${session} is ${appId}'s agent now, but it changed before it got the app's skills (${now.error}). Choose it again to try again.` };
      target = now.seat;
    }
    // A skill whose name the agent already has is skipped and said (appSkillsForSeat); the app's others still go.
    const fit = target ? appSkillsForSeat(target, appId, skills.entries, deps.catalogRoot) : { keep: skills.entries, refused: [] };
    const givenTo = target ? await refresh(deps, target, reconcileAppSkills(target, appId, skills.entries, deps.catalogRoot)) : null;
    return { ok: true, agent: store.get(appId), before, removedFrom, givenTo, skills: fit.keep.map((e) => e.id), refused: [...skills.refused, ...fit.refused] };
  });
}

/** refreshAppAgents for a caller that never waits on it: the deps are built inside the chain, so a failure there (a settings file that
 *  can't be read) is reported through `warn` like any other, never an unhandled rejection; and a seat whose copy couldn't be written (an
 *  operator's edit in the way) is reported too, though the refresh itself resolved. */
export function refreshAppAgentsQuietly(build: () => AppAgentDeps, warn: (message: string) => void): Promise<void> {
  return Promise.resolve().then(() => refreshAppAgents(build())).then((moves) => {
    for (const m of moves ?? []) if (m?.disk && !m.disk.ok) warn(`app skills not refreshed on ${m.seat}: ${m.disk.errors.join("; ") || "the copy couldn't be written"}`);
  }, (e: unknown) => { warn(`app skills not refreshed: ${(e as Error)?.message ?? String(e)}`); });
}

/** Re-project every recorded app's skills from the app as it is now (an update, a moved release, a removed app), on its agent's seat:
 *  at the daemon's start and after an app is added, updated, turned on or archived. An app that isn't installed any more loses its
 *  skills (its record stays, so turning it back on gives them again). */
export async function refreshAppAgents(deps: AppAgentDeps): Promise<SeatMove[]> {
  const out: SeatMove[] = [];
  for (const agent of new AppAgentStore(deps.db, deps.now).list()) {
    const moved = await oneAtATime(agent.appId, async () => {
      // Read again in the app's turn: a pick that ran first may have moved it.
      const now = new AppAgentStore(deps.db, deps.now).get(agent.appId);
      const seat = now ? seatOf(deps.db, now.rigId, now.logicalId) : null;
      return seat ? refresh(deps, seat, reconcileAppSkills(seat, agent.appId, deps.appSkills(agent.appId)?.entries ?? [], deps.catalogRoot)) : null;
    });
    if (moved) out.push(moved);
  }
  return out;
}
