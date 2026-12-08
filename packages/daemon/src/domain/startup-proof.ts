import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import type { AgentActivityStore } from "./agent-activity-store.js";
import type { NodeOriented } from "./types.js";

// OPR.0.4.3.06 — startup proof (challenge-verified orientation).
//
// When authored startup selects authenticated proof, at a fresh (or fresh-fallback) managed launch the daemon
// issues a per-launch, content-derived CHALLENGE and persists its ground
// truth as an append-only `node.startup_challenged` event (challengeId +
// contractHash). The agent, after reading its startup contract, emits an
// identity-bound `startup_proof` carrying { challengeId, answer }. The daemon
// VERIFIES: identity resolves, the challengeId is THIS launch's (anti-replay),
// and the answer matches the expected answer recomputed from the persisted
// contract hash. Only a verified proof appends `node.startup_proof_verified`
// and projects `oriented: verified` — DISTINCT from `startup_status: ready`,
// which only ever means delivered/interactive. A bare ACK / empty / wrong /
// replayed / identity-mismatched answer is rejected (append-only) and NEVER
// renders oriented.
//
// The expected answer is a pure function of (challengeId, contractHash) and is
// never persisted — it is recomputed at verify time from the persisted hash,
// so later startup-file drift cannot change proof truth (the persisted
// contractHash freezes the launch-time contract).

export type { NodeOriented } from "./types.js";

/** Per-reason reject code (append-only audit; never collapses into ready). */
export type ProofRejectReason =
  | "identity_unbound"
  | "identity_mismatch"
  | "challenge_stale"
  | "contract_mismatch"
  | "bare_ack";

export interface IssuedChallenge {
  challengeId: string;
  contractHash: string;
  /** Recomputable; handed to the prompt so the agent can answer. Not persisted. */
  expectedAnswer: string;
  /** The block appended to / delivered as the startup prompt. */
  promptBlock: string;
}

/** A presence-floor ACK is never proof (business rule 2). */
const BARE_ACK_TOKENS = new Set(["", "ack", "ok", "ready", "done", "oriented", "acknowledged"]);

export function computeContractHash(contractSource: string): string {
  return createHash("sha256").update(contractSource).digest("hex");
}

export function computeExpectedAnswer(challengeId: string, contractHash: string): string {
  return createHash("sha256").update(`${challengeId}:${contractHash}`).digest("hex").slice(0, 32);
}

/**
 * Claude Code shows a long paste as pasted content and won't act on an instruction found only there.
 * This short line arrives as the person's own turn and asks the seat to run the command from the
 * challenge in its startup text. It carries no challenge id or answer, so a proof still shows the
 * startup text was read.
 */
export const STARTUP_PROOF_INSTRUCTION_LINE =
  "OpenRig, which launched this seat: please read your startup text above and run the startup-proof command from its orientation challenge.";

function buildProofSubmissionCommand(challengeId: string, expectedAnswer: string): string {
  return `rig startup-proof submit --challenge-id ${challengeId} --answer ${expectedAnswer}`;
}

function buildPromptBlock(challengeId: string, expectedAnswer: string): string {
  return [
    "--- OpenRig startup orientation challenge ---",
    `challengeId: ${challengeId}`,
    "After you have read your startup contract (all the files/identity above),",
    "prove you oriented by submitting an authenticated startup_proof with EXACTLY:",
    `  answer: ${expectedAnswer}`,
    "",
    "If you can run shell commands, run this after reading the contract:",
    buildProofSubmissionCommand(challengeId, expectedAnswer),
    "If you only have MCP tools, call rig_startup_proof_submit with challengeId and answer from above.",
    "A bare acknowledgement (\"ack\"/\"ready\") is presence only, NEVER proof.",
    "--------------------------------------------",
  ].join("\n");
}

/**
 * Derive + persist (append-only event) a per-launch challenge and return the
 * prompt block. Call at fresh/fresh-fallback managed launch, BEFORE the
 * startup prompt is delivered, so the ground truth exists before any proof.
 */
export function issueStartupChallenge(
  eventBus: EventBus,
  input: { rigId: string; nodeId: string; contractSource: string },
): IssuedChallenge {
  const challengeId = randomBytes(16).toString("hex");
  const contractHash = computeContractHash(input.contractSource);
  const expectedAnswer = computeExpectedAnswer(challengeId, contractHash);

  eventBus.emit({
    type: "node.startup_challenged",
    rigId: input.rigId,
    nodeId: input.nodeId,
    challengeId,
    contractHash,
  });

  return { challengeId, contractHash, expectedAnswer, promptBlock: buildPromptBlock(challengeId, expectedAnswer) };
}

export interface StartupProofInput {
  sessionName?: string | null;
  nodeId?: string | null;
  runtime?: string | null;
  challengeId?: string | null;
  answer?: string | null;
}

export type StartupProofResult =
  | { ok: true; nodeId: string; rigId: string; challengeId: string }
  | { ok: false; code: ProofRejectReason; error: string };

interface ChallengeRow {
  type: string;
  payload: string;
  seq: number;
}

/**
 * Verify an agent-emitted startup proof against the persisted per-launch
 * challenge. Identity-bound + anti-replay + content-correct, or an
 * append-only rejection with a per-reason code. Never sets `ready`; never
 * routes through updateStartupStatus.
 */
export function verifyStartupProof(
  deps: { store: AgentActivityStore; eventBus: EventBus },
  input: StartupProofInput,
): StartupProofResult {
  const { store, eventBus } = deps;
  const db = store.db;

  // (a) IDENTITY — resolve {sessionId,nodeId,rigId}; an unknown identity is
  // rejected and NO node-scoped state is projected (we cannot attribute an
  // event to an unknown node).
  const resolved = store.resolveSession({ sessionName: input.sessionName, nodeId: input.nodeId, runtime: input.runtime });
  if (!resolved) {
    return { ok: false, code: "identity_unbound", error: "startup_proof did not resolve to a managed session/node" };
  }

  // (a2) IDENTITY BINDING — the proof must bind to BOTH nodeId AND sessionName.
  // `resolveSession` prioritizes nodeId and does NOT cross-check a supplied
  // sessionName, so a proof carrying nodeId=node-a + sessionName=node-b would
  // otherwise resolve to (and false-verify) node-a while claiming node-b's
  // identity. Reject any conflict. We do NOT emit a node-scoped rejection for
  // the resolved node here (mirroring identity_unbound): a mismatched /
  // cross-seat / malformed proof must not touch the resolved node's projection
  // at all — never verify it, and never downgrade it to `rejected` either.
  // (runtime is a non-authoritative hint used for hook classification, not an
  // identity key — the seat identity is the nodeId<->sessionName binding.)
  if (input.sessionName && input.sessionName !== resolved.sessionName) {
    return { ok: false, code: "identity_mismatch", error: "startup_proof nodeId and sessionName resolve to different seats" };
  }

  // A new lean launch retires any earlier challenge without deleting history.
  const challengeRow = db.prepare(
    "SELECT type, payload, seq FROM events WHERE node_id = ? AND type IN ('node.startup_challenged','node.startup_proof_skipped') ORDER BY seq DESC LIMIT 1"
  ).get(resolved.nodeId) as ChallengeRow | undefined;
  if (!challengeRow || challengeRow.type === "node.startup_proof_skipped") {
    // Never challenged (e.g. a resumed restore, or a non-agent path). A proof
    // has nothing to verify against — reject as stale WITHOUT appending an
    // event, so the node's oriented projection stays honest (`n-a`).
    return { ok: false, code: "challenge_stale", error: "no active startup challenge for this node" };
  }

  let current: { challengeId: string; contractHash: string };
  try {
    current = JSON.parse(challengeRow.payload) as { challengeId: string; contractHash: string };
  } catch {
    return { ok: false, code: "challenge_stale", error: "startup challenge payload unreadable" };
  }

  const answer = (input.answer ?? "").trim();
  const emitRejected = (reason: ProofRejectReason) => {
    eventBus.emit({
      type: "node.startup_proof_rejected",
      rigId: resolved.rigId,
      nodeId: resolved.nodeId,
      challengeId: input.challengeId ?? null,
      reason,
    });
  };

  // (b) THIS-LAUNCH — the answered challenge must be the current one. A
  // replayed prior-launch answer carries a stale challengeId.
  if (!input.challengeId || input.challengeId !== current.challengeId) {
    emitRejected("challenge_stale");
    return { ok: false, code: "challenge_stale", error: "challengeId does not match this launch's challenge (replay/stale)" };
  }

  // (d) bare-ACK / empty / presence-floor is never proof.
  if (BARE_ACK_TOKENS.has(answer.toLowerCase())) {
    emitRejected("bare_ack");
    return { ok: false, code: "bare_ack", error: "a bare acknowledgement is presence only, never proof" };
  }

  // (c) CONTRACT — recompute the expected answer from the persisted contract
  // hash. A plausible-but-content-wrong answer is rejected.
  const expected = computeExpectedAnswer(current.challengeId, current.contractHash);
  if (answer !== expected) {
    emitRejected("contract_mismatch");
    return { ok: false, code: "contract_mismatch", error: "proof answer does not match the delivered startup contract" };
  }

  eventBus.emit({
    type: "node.startup_proof_verified",
    rigId: resolved.rigId,
    nodeId: resolved.nodeId,
    sessionId: resolved.sessionId,
    challengeId: current.challengeId,
    contractHash: current.contractHash,
  });

  return { ok: true, nodeId: resolved.nodeId, rigId: resolved.rigId, challengeId: current.challengeId };
}

/** A reminder is only useful until this session has proved this launch's challenge. */
export function hasVerifiedStartupProof(
  db: Database.Database,
  input: { nodeId: string; sessionId: string; challengeId: string },
): boolean {
  return db.prepare(`
    SELECT 1 FROM events
    WHERE node_id = ? AND type = 'node.startup_proof_verified'
      AND CASE WHEN json_valid(payload) THEN
        json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.challengeId') = ?
      ELSE 0 END
    LIMIT 1
  `).get(input.nodeId, input.sessionId, input.challengeId) !== undefined;
}

/**
 * Project the oriented signal for a node from the append-only proof events.
 * `verified` requires a verified proof for the CURRENT (latest) challenge;
 * `missing` = challenged but not yet proven; `rejected` = the latest proof for
 * the current challenge was rejected; `n-a` = no active challenge, including
 * an explicitly lean fresh launch. NEVER derived from startup_status.
 */
type OrientedEventRow = { type: string; payload: string; seq: number };

/**
 * The pure oriented fold over ONE node's proof events (seq DESC). Extracted
 * verbatim from the prior inline `deriveOriented` body so the per-node reader
 * and the FS-1 W1.3 S2 batched builder (`buildOrientedMap`) share ONE
 * implementation — same verdicts by construction, no drift.
 */
function orientedFromRows(rows: OrientedEventRow[]): NodeOriented {
  const challengeRow = rows.find((r) => r.type === "node.startup_challenged" || r.type === "node.startup_proof_skipped");
  if (!challengeRow || challengeRow.type === "node.startup_proof_skipped") return "n-a";
  let currentChallengeId: string;
  try {
    currentChallengeId = (JSON.parse(challengeRow.payload) as { challengeId: string }).challengeId;
  } catch {
    return "n-a";
  }

  // The most-recent proof event referencing the current challenge decides
  // verified-vs-rejected (a later verify overrides an earlier reject).
  for (const row of rows) {
    if (row.seq <= challengeRow.seq) break;
    if (row.type !== "node.startup_proof_verified" && row.type !== "node.startup_proof_rejected") continue;
    let cid: string | null = null;
    try { cid = (JSON.parse(row.payload) as { challengeId: string | null }).challengeId; } catch { continue; }
    if (cid !== currentChallengeId) continue;
    return row.type === "node.startup_proof_verified" ? "verified" : "rejected";
  }
  return "missing";
}

export function deriveOriented(db: Database.Database, nodeId: string): NodeOriented {
  const rows = db.prepare(
    "SELECT type, payload, seq FROM events WHERE node_id = ? AND type IN ('node.startup_challenged','node.startup_proof_skipped','node.startup_proof_verified','node.startup_proof_rejected') ORDER BY seq DESC"
  ).all(nodeId) as OrientedEventRow[];
  return orientedFromRows(rows);
}

/**
 * FS-1 W1.3 S2 — batch `deriveOriented` for the whole fleet in ONE query
 * instead of one query per node (the ~175-query-per-poll residual). Fetches all
 * proof events, groups by `node_id` (ORDER BY node_id, seq DESC preserves each
 * node's seq-DESC order exactly), and runs the SAME `orientedFromRows` fold per
 * node. Byte-identical to per-node `deriveOriented`: `deriveOriented` is
 * node-scoped, so the per-node subset of rows + the identical fold yield the
 * identical verdict. Nodes with no proof events are simply absent (caller
 * defaults to "n-a", matching the no-challenge branch).
 * An optional rig scope reads only its current nodes' history, retaining the
 * same per-node fold without materializing other rigs' proof events.
 */
export function buildOrientedMap(db: Database.Database, rigId?: string): Map<string, NodeOriented> {
  // Inventory only consumes the current rig's nodes. Scope by node identity,
  // not events.rig_id: a node's proof history can predate its current rig.
  const scope = rigId === undefined ? "" : " AND node_id IN (SELECT id FROM nodes WHERE rig_id = ?)";
  const rows = db.prepare(
    "SELECT node_id, type, payload, seq FROM events WHERE type IN ('node.startup_challenged','node.startup_proof_skipped','node.startup_proof_verified','node.startup_proof_rejected')" + scope + " ORDER BY node_id, seq DESC"
  ).all(...(rigId === undefined ? [] : [rigId])) as Array<{ node_id: string; type: string; payload: string; seq: number }>;
  const byNode = new Map<string, OrientedEventRow[]>();
  for (const r of rows) {
    let list = byNode.get(r.node_id);
    if (!list) { list = []; byNode.set(r.node_id, list); }
    list.push({ type: r.type, payload: r.payload, seq: r.seq });
  }
  const out = new Map<string, NodeOriented>();
  for (const [nodeId, nodeRows] of byNode) out.set(nodeId, orientedFromRows(nodeRows));
  return out;
}
