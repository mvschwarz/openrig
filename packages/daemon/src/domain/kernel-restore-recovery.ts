import type Database from "better-sqlite3";
import { z } from "zod";
import type { SessionProbe } from "../adapters/tmux.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";

const seatSchema = z.object({
  nodeId: z.string().min(1),
  sessionId: z.string().min(1),
  sessionName: z.string().min(1),
  pane: z.string().min(1),
  generation: z.string().min(1),
  cleared: z.boolean(),
}).strict();
const kernelSchema = z.object({
  version: z.literal(1),
  seats: z.array(seatSchema).nonempty(),
  retryOf: z.number().int().positive().optional(),
}).strict();
const startedSchema = z.object({ snapshotId: z.string().min(1), kernelRecovery: kernelSchema });
const progressSchema = z.object({ type: z.enum(["restore.kernel_seat_cleared", "restore.kernel_seat_compensated"]), rigId: z.string(),
  nodeId: z.string().min(1), attemptId: z.number().int().positive() }).strict();

export type KernelRestoreSeat = z.infer<typeof seatSchema>;
export type KernelRestoreWitness = z.infer<typeof kernelSchema>;
export interface InterruptedKernelRestore {
  attemptId: number;
  snapshotId: string;
  seats: KernelRestoreSeat[];
}

type InterruptedRestoreBlock = "progress_changed" | "seats_changed" | "terminal_present" | "terminal_unconfirmed";
type InterruptedRestoreProbe = { kind: "none" }
  | { kind: "blocked"; attemptId: number; reason: InterruptedRestoreBlock }
  | { kind: "ready"; attempt: InterruptedKernelRestore };

function parsePayload(payload: string): unknown {
  try { return JSON.parse(payload); } catch { return undefined; }
}

/** Whether a seat was unclaimed: its binding is gone and its newest session is detached. A stopped seat is unbound too, but
 *  exited; one an interrupted restore had cleared is unbound and superseded. */
export function seatWasReleased(db: Database.Database, sessions: SessionRegistry, nodeId: string): boolean {
  if (sessions.getBindingForNode(nodeId)) return false;
  const newest = db.prepare("SELECT status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(nodeId) as { status: string } | undefined;
  return newest?.status === "detached";
}

/** The seats an automatic restore brings back: not one attached as an external CLI, whose process OpenRig doesn't run,
 *  nor one that was unclaimed. */
export function restorableSeats<N extends { id: string }>(db: Database.Database, sessions: SessionRegistry, nodes: readonly N[]): N[] {
  return nodes.filter(node => seatProcessOwner(resolveSeatKind(sessions.getBindingForNode(node.id)?.attachmentType)) === "openrig"
    && !seatWasReleased(db, sessions, node.id));
}

function matchesSeats(db: Database.Database, sessions: SessionRegistry, seats: KernelRestoreSeat[]): boolean {
  const newest = db.prepare(`SELECT id, session_name, status, intentionally_stopped, origin
    FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`);
  return seats.every(seat => {
    const row = newest.get(seat.nodeId) as
      { id: string; session_name: string; status: string; intentionally_stopped: number; origin: string } | undefined;
    if (!row || row.id !== seat.sessionId || row.session_name !== seat.sessionName || row.origin !== "launched"
      || row.intentionally_stopped !== 0 || stopBeforeStart(db, seat.nodeId)
      || sessions.currentOccupantTenure(seat.nodeId)?.generationUuid !== seat.generation) return false;
    const binding = sessions.getBindingForNode(seat.nodeId);
    return seat.cleared ? row.status === "superseded" && binding === null
      : row.status === "detached" && binding?.attachmentType === "tmux"
        && binding.tmuxSession === seat.sessionName && binding.tmuxPane === seat.pane;
  });
}

/** An automatic restore records the seats it brings back, when every one is fully identified and daemon-owned. Ordinary
 *  restoration still works when old databases or adopted seats cannot supply a recovery witness. */
export function captureKernelRestoreWitness(db: Database.Database, sessions: SessionRegistry,
  rig: NonNullable<ReturnType<RigRepository["getRig"]>>): KernelRestoreWitness | undefined {
  if (rig.rig.name !== "kernel") return;
  const latest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1");
  const seats = restorableSeats(db, sessions, rig.nodes).map(node => {
    const binding = sessions.getBindingForNode(node.id);
    const session = latest.get(node.id) as { id: string } | undefined;
    return { nodeId: node.id, sessionId: session?.id, sessionName: binding?.tmuxSession,
      pane: binding?.tmuxPane, generation: sessions.currentOccupantTenure(node.id)?.generationUuid, cleared: false };
  });
  const parsed = kernelSchema.safeParse({ version: 1, seats });
  if (parsed.success && matchesSeats(db, sessions, parsed.data.seats)) return parsed.data;
}

function readInterruptedKernelRestore(db: Database.Database, rigs: RigRepository, sessions: SessionRegistry,
  rigId: string): InterruptedRestoreProbe {
  const rig = rigs.getRig(rigId);
  const kernels = rigs.findUnarchivedRigsByName("kernel");
  if (!rig || kernels.length !== 1 || kernels[0]?.id !== rigId) return { kind: "none" };
  const latest = db.prepare(`SELECT seq, type, payload FROM events WHERE rig_id = ?
    AND type IN ('restore.started', 'restore.completed', 'restore.subset_completed', 'rig.stopped') ORDER BY seq DESC LIMIT 1`)
    .get(rigId) as { seq: number; type: string; payload: string } | undefined;
  if (latest?.type !== "restore.started") return { kind: "none" };
  const started = startedSchema.safeParse(parsePayload(latest.payload));
  if (!started.success) return { kind: "none" };
  const { snapshotId, kernelRecovery } = started.data;
  const invalidProgress = { kind: "blocked", attemptId: latest.seq, reason: "progress_changed" } as const;
  const progressRows = db.prepare(`SELECT payload FROM events WHERE rig_id = ? AND seq > ?
    AND type IN ('restore.kernel_seat_cleared', 'restore.kernel_seat_compensated') ORDER BY seq`)
    .all(rigId, latest.seq) as Array<{ payload: string }>;
  const progress = new Map<string, boolean>();
  for (const row of progressRows) {
    const event = progressSchema.safeParse(parsePayload(row.payload));
    if (!event.success || event.data.rigId !== rigId || event.data.attemptId !== latest.seq) return invalidProgress;
    const { type, nodeId } = event.data;
    const cleared = type === "restore.kernel_seat_cleared";
    // One clear per seat in an attempt, followed at most by its compensation.
    if (cleared ? progress.has(nodeId) : progress.get(nodeId) !== true) return invalidProgress;
    progress.set(nodeId, cleared);
  }
  if (kernelRecovery.seats.some(seat => seat.cleared && progress.has(seat.nodeId))) return invalidProgress;
  const seats = kernelRecovery.seats.map(seat => {
    const clearedThisAttempt = progress.get(seat.nodeId);
    progress.delete(seat.nodeId);
    return { ...seat, cleared: clearedThisAttempt ?? seat.cleared };
  });
  const nodeIds = new Set(seats.map(seat => seat.nodeId));
  if (progress.size) return invalidProgress;
  const rigNodeIds = new Set(rig.nodes.map(node => node.id));
  if (nodeIds.size !== seats.length || seats.some(seat => !rigNodeIds.has(seat.nodeId))
    || restorableSeats(db, sessions, rig.nodes).some(node => !nodeIds.has(node.id)) || !matchesSeats(db, sessions, seats)) {
    return { kind: "blocked", attemptId: latest.seq, reason: "seats_changed" };
  }
  return { kind: "ready", attempt: { attemptId: latest.seq, snapshotId, seats } };
}

/** Require positive absence on the terminal server. Reread the attempt and seats after the probe. */
export async function probeInterruptedKernelRestore(db: Database.Database, rigs: RigRepository, sessions: SessionRegistry,
  rigId: string, probe: (name: string) => Promise<SessionProbe>): Promise<InterruptedRestoreProbe> {
  let before: InterruptedRestoreProbe;
  try {
    before = readInterruptedKernelRestore(db, rigs, sessions, rigId);
  } catch {
    return { kind: "none" }; // Unreadable evidence cannot establish a usable attempt.
  }
  if (before.kind !== "ready") return before;
  const { attemptId, seats } = before.attempt;
  try {
    const terminal = await Promise.all(seats.map(seat => probe(seat.sessionName)));
    if (terminal.some(result => result.state === "present")) return { kind: "blocked", attemptId, reason: "terminal_present" };
    if (!terminal.every(result => result.state === "absent")) return { kind: "blocked", attemptId, reason: "terminal_unconfirmed" };
  } catch {
    return { kind: "blocked", attemptId, reason: "terminal_unconfirmed" };
  }
  try {
    const after = readInterruptedKernelRestore(db, rigs, sessions, rigId);
    if (after.kind === "blocked" && after.attemptId === attemptId) return after;
    if (after.kind === "ready" && after.attempt.attemptId === attemptId
      && after.attempt.seats.every((seat, index) => seat.cleared === seats[index]?.cleared)) {
      return after;
    }
  } catch { /* The second read must still prove the same attempt. */ }
  return { kind: "blocked", attemptId, reason: "progress_changed" };
}
