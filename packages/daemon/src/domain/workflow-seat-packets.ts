import { shellQuote } from "../adapters/shell-quote.js";
import type { QueueItem, QueueRepository, QueueState } from "./queue-repository.js";
import type { WorkflowRuntime } from "./workflow-runtime.js";
import { renderWorkflowProjectCommand } from "./workflow-projector.js";

/** The seat's open rows read for workflow packets, newest first. */
const OPEN_ROW_LIMIT = 500;
/** Packets listed in one answer; past this the answer says how many more there are. */
export const SEAT_PACKET_LIMIT = 10;
const OPEN_STATES: QueueState[] = ["in-progress", "pending", "blocked"];
const STATE_ORDER: Record<string, number> = { "in-progress": 0, pending: 1, blocked: 2 };

export interface SeatWorkflowPacket {
  instanceId: string;
  instanceStatus: string;
  workflow: string;
  packetId: string;
  queueState: string;
  stepId: string | null;
  actorRole: string | null;
  objective: string | null;
  /** The packet's own close command, exactly as its body renders it; null when the step is not known. */
  continuation: string | null;
  /** The packet-bound guidance reader's compact answer, or why it could not be read. */
  guidance:
    | { state: "selected" | "unselected" | "unknown"; lines: string[]; expansionCommand: string }
    | { state: "unavailable"; reason: string; expansionCommand: string };
}

export interface SeatWorkflowPackets {
  packets: SeatWorkflowPacket[];
  /** Current packets not listed because of SEAT_PACKET_LIMIT. */
  omitted: number;
  /** Open rows past OPEN_ROW_LIMIT were not read, so a packet may be missing. */
  rowsTruncated: boolean;
  /** Rows that name a workflow instance this reader could not use, said rather than dropped. */
  unknowns: string[];
}

const instanceTags = (row: QueueItem) => [...new Set((row.tags ?? [])
  .flatMap((tag) => tag.split(",").map((part) => part.trim()))
  .filter((tag) => tag.startsWith("instance:") && tag.length > "instance:".length)
  .map((tag) => tag.slice("instance:".length)))];

/**
 * The seat's current workflow packets: its open rows that are on their instance's current frontier, each with its step,
 * objective, close command and the packet-bound guidance, read the way a packet's own body and wait reminder read them.
 * Nothing is chosen: every current packet is listed, and a row this reader cannot place is named in `unknowns`.
 */
export function readSeatWorkflowPackets(input: {
  queueRepo: QueueRepository;
  runtime: WorkflowRuntime | undefined;
  session: string;
}): SeatWorkflowPackets {
  const answer: SeatWorkflowPackets = { packets: [], omitted: 0, rowsTruncated: false, unknowns: [] };
  if (!input.runtime) {
    answer.unknowns.push("the workflow runtime is not available in this daemon");
    return answer;
  }
  const runtime = input.runtime;
  const rows = input.queueRepo.list({ destinationSession: input.session, state: OPEN_STATES, limit: OPEN_ROW_LIMIT + 1 });
  answer.rowsTruncated = rows.length > OPEN_ROW_LIMIT;
  const current: Array<{ row: QueueItem; instanceId: string }> = [];
  for (const row of rows.slice(0, OPEN_ROW_LIMIT)) {
    const ids = instanceTags(row);
    if (ids.length === 0) continue;
    if (ids.length > 1) {
      answer.unknowns.push(`${row.qitemId} names several workflow instances (${ids.join(", ")})`);
      continue;
    }
    const instance = runtime.instanceStore.getById(ids[0]!);
    if (!instance) {
      answer.unknowns.push(`${row.qitemId} names workflow instance ${ids[0]}, which this daemon does not have`);
      continue;
    }
    // Only a packet on its instance's current frontier is current work; an older row of the same instance is not.
    if (instance.currentFrontier.includes(row.qitemId)) current.push({ row, instanceId: instance.instanceId });
  }
  current.sort((a, b) => (STATE_ORDER[a.row.state] ?? 9) - (STATE_ORDER[b.row.state] ?? 9)
    || a.instanceId.localeCompare(b.instanceId) || a.row.qitemId.localeCompare(b.row.qitemId));
  answer.omitted = Math.max(0, current.length - SEAT_PACKET_LIMIT);
  for (const { row, instanceId } of current.slice(0, SEAT_PACKET_LIMIT)) {
    const instance = runtime.instanceStore.getByIdOrThrow(instanceId);
    const spec = runtime.specCache.getForInstance(instance)?.spec;
    const binding = runtime.instanceStore.getFrontierBinding(instanceId, row.qitemId);
    const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
    const step = stepId ? spec?.steps.find((candidate) => candidate.id === stepId) : undefined;
    // Quoted as the guidance reader quotes its own expansion command.
    const expansionCommand = `rig workflow guidance ${shellQuote(instanceId)} --packet ${shellQuote(row.qitemId)}`;
    let guidance: SeatWorkflowPacket["guidance"];
    try {
      const read = runtime.guidance(instanceId, { packetId: row.qitemId });
      guidance = { state: read.state as "selected" | "unselected" | "unknown", lines: read.lines, expansionCommand: read.expansionCommand };
    } catch (error) {
      guidance = { state: "unavailable", reason: error instanceof Error ? error.message : String(error), expansionCommand };
    }
    answer.packets.push({
      instanceId,
      instanceStatus: instance.status,
      workflow: `${instance.workflowName}@${instance.workflowVersion}`,
      packetId: row.qitemId,
      queueState: row.state,
      stepId: stepId ?? null,
      actorRole: step?.actor_role ?? null,
      objective: step?.objective ?? null,
      continuation: stepId ? renderWorkflowProjectCommand({ instanceId, packetId: row.qitemId, step: step ?? { id: stepId },
        binding: instance.lifecycleBinding }) : null,
      guidance,
    });
  }
  return answer;
}
