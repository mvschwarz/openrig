import type Database from "better-sqlite3";
import { z } from "zod";
import type { SessionProbe } from "../adapters/tmux.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";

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

/** An automatic restore records only a fully identified, daemon-owned kernel. Ordinary restoration
 *  still works when old databases or adopted seats cannot supply a recovery witness. */
export function captureKernelRestoreWitness(db: Database.Database, sessions: SessionRegistry,
  rig: NonNullable<ReturnType<RigRepository["getRig"]>>): KernelRestoreWitness | undefined {
  if (rig.rig.name !== "kernel" || !rig.nodes.length) return;
  const latest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1");
  const seats = rig.nodes.map(node => {
    const binding = sessions.getBindingForNode(node.id);
    const session = latest.get(node.id) as { id: string } | undefined;
    return { nodeId: node.id, sessionId: session?.id, sessionName: binding?.tmuxSession,
      pane: binding?.tmuxPane, generation: sessions.currentOccupantTenure(node.id)?.generationUuid, cleared: false };
  });
  const parsed = kernelSchema.safeParse({ version: 1, seats });
  if (parsed.success && matchesSeats(db, sessions, parsed.data.seats)) return parsed.data;
}

function readInterruptedKernelRestore(db: Database.Database, rigs: RigRepository, sessions: SessionRegistry,
  rigId: string): InterruptedKernelRestore | null {
  const rig = rigs.getRig(rigId);
  const kernels = rigs.findUnarchivedRigsByName("kernel");
  if (!rig || kernels.length !== 1 || kernels[0]?.id !== rigId) return null;
  const latest = db.prepare(`SELECT seq, type, payload FROM events WHERE rig_id = ?
    AND type IN ('restore.started', 'restore.completed', 'restore.subset_completed', 'rig.stopped') ORDER BY seq DESC LIMIT 1`)
    .get(rigId) as { seq: number; type: string; payload: string } | undefined;
  if (latest?.type !== "restore.started") return null;
  const started = startedSchema.safeParse(JSON.parse(latest.payload));
  if (!started.success) return null;
  const { snapshotId, kernelRecovery } = started.data;
  const progressRows = db.prepare(`SELECT payload FROM events WHERE rig_id = ? AND seq > ?
    AND type IN ('restore.kernel_seat_cleared', 'restore.kernel_seat_compensated') ORDER BY seq`)
    .all(rigId, latest.seq) as Array<{ payload: string }>;
  const progress = new Map<string, boolean>();
  for (const row of progressRows) {
    const event = progressSchema.safeParse(JSON.parse(row.payload));
    if (!event.success || event.data.rigId !== rigId || event.data.attemptId !== latest.seq) return null;
    const { type, nodeId } = event.data;
    const cleared = type === "restore.kernel_seat_cleared";
    // One clear per seat in an attempt, followed at most by its compensation.
    if (cleared ? progress.has(nodeId) : progress.get(nodeId) !== true) return null;
    progress.set(nodeId, cleared);
  }
  if (kernelRecovery.seats.some(seat => seat.cleared && progress.has(seat.nodeId))) return null;
  const seats = kernelRecovery.seats.map(seat => {
    const clearedThisAttempt = progress.get(seat.nodeId);
    progress.delete(seat.nodeId);
    return { ...seat, cleared: clearedThisAttempt ?? seat.cleared };
  });
  const nodeIds = new Set(seats.map(seat => seat.nodeId));
  if (progress.size || seats.length !== rig.nodes.length || nodeIds.size !== seats.length
    || rig.nodes.some(node => !nodeIds.has(node.id)) || !matchesSeats(db, sessions, seats)) return null;
  return { attemptId: latest.seq, snapshotId, seats };
}

/** Require positive absence on the terminal server. Reread the attempt and seats after the probe. */
export async function probeInterruptedKernelRestore(db: Database.Database, rigs: RigRepository, sessions: SessionRegistry,
  rigId: string, probe: (name: string) => Promise<SessionProbe>): Promise<InterruptedKernelRestore | null> {
  try {
    const before = readInterruptedKernelRestore(db, rigs, sessions, rigId);
    if (!before) return null;
    const terminal = await Promise.all(before.seats.map(seat => probe(seat.sessionName)));
    if (!terminal.every(result => result.state === "absent")) return null;
    const after = readInterruptedKernelRestore(db, rigs, sessions, rigId);
    if (after?.attemptId === before.attemptId && after.seats.every((seat, index) => seat.cleared === before.seats[index]?.cleared)) {
      return after;
    }
  } catch { /* Corrupt or unavailable evidence cannot authorize a second launch. */ }
  return null;
}
