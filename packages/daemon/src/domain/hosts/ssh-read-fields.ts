// What a read from an ssh-registered host may carry back: the fields the topology view draws, and nothing else. The
// remote daemon answers these routes with working directories, resume IDs and commands, attach commands, transcript
// paths and free text. A list of what may cross means a field added there later stays on that machine until named here.

/** `true` keeps a string, number, boolean or null. An object keeps only its own named fields. */
interface FieldList { [name: string]: true | FieldList }

const RIG_SUMMARY_FIELDS: FieldList = { id: true, name: true, lifecycleState: true, hasLiveAgents: true };

const SEAT_FIELDS: FieldList = {
  nodeId: true, logicalId: true, podNamespace: true, nodeKind: true, canonicalSessionName: true,
  runtime: true, model: true, effort: true, effortSource: true,
  sessionStatus: true, startupStatus: true, lifecycleState: true, terminalActive: true, attachmentType: true,
  needsAttention: true, arbitratedNeedsInput: true,
  hasAssignedWork: true, assignedWorkCount: true, pendingWorkCount: true, inProgressWorkCount: true, blockedWorkCount: true,
  contextUsage: { availability: true, usedPercentage: true, fresh: true, compactionUsedPercentage: true },
  activityState: { activity: true, display: true, decidedBy: true, needsInput: { count: true }, usageLimit: { rung: true } },
  agentActivity: { state: true },
  identityVerdict: { verdict: true, reason: true },
  communityHarness: { community: true },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(record: Record<string, unknown>, fields: FieldList): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(fields)) {
    const value = record[name];
    if (value === undefined) continue;
    if (value === null) kept[name] = null;
    else if (rule === true) {
      if (typeof value !== "object") kept[name] = value;
    } else if (isRecord(value)) kept[name] = pick(value, rule);
  }
  return kept;
}

/** The answer to `path` cut to its allowed fields, or null when it isn't the list of records that read returns. */
export function filterSshRead(path: string, body: string): Record<string, unknown>[] | null {
  let rows: unknown;
  try { rows = JSON.parse(body); } catch { return null; }
  if (!Array.isArray(rows) || !rows.every(isRecord)) return null;
  const fields = path === "/api/rigs/summary" ? RIG_SUMMARY_FIELDS : SEAT_FIELDS;
  return rows.map((row) => pick(row, fields));
}
