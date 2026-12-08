import { statSync } from "node:fs";
import { effectiveRuntimeHome } from "./seat-runtime-home.js";
import type { SessionRegistry } from "./session-registry.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import { ProcessCensus } from "./process-census.js";
import { CodexThreadIdResolver } from "./codex-thread-id.js";
import {
  processStartMismatchesVerdict,
  resolveIdentityVerifiedClaudeRecord,
  resolveLiveCodexThreadId,
  verifiedPaneProcessChain,
} from "./model-divergence/current-generation-record.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { DeliveryGuardError } from "./seat-delivery-guard.js";

export interface ExpectedConversation {
  nodeId: string;
  sessionName: string;
  runtime: "claude-code" | "codex";
  nativeId: string;
}
export interface ExpectedActivity {
  eventSeq: number;
  occupantGeneration: string;
}
export type ActivityCondition = "matched" | "superseded" | "unchecked";
export const EXPECTED_ACTIVITY_SUPERSEDED = "expected_activity_superseded";
const census = new ProcessCensus({ freshnessMs: 0 });
const nativeDefaultThreads = new CodexThreadIdResolver();
function unavailable(message: string): never { throw new DeliveryGuardError("expected_identity_unavailable", message); }
function mismatch(message: string): never { throw new DeliveryGuardError("expected_identity_mismatch", message); }

export function expectedConversation(value: unknown): ExpectedConversation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DeliveryGuardError("invalid_expected_identity", "An expected conversation identity is required.");
  const raw = value as Record<string, unknown>;
  for (const key of ["nodeId", "sessionName", "nativeId"]) {
    if (typeof raw[key] !== "string" || !(raw[key] as string).length || (raw[key] as string).length > 256 || /\s/.test(raw[key] as string))
      throw new DeliveryGuardError("invalid_expected_identity", `Expected identity needs a nonempty ${key}, without whitespace.`);
  }
  if (raw.runtime !== "claude-code" && raw.runtime !== "codex") throw new DeliveryGuardError("invalid_expected_identity", "Expected identity supports claude-code or codex only.");
  return { nodeId: raw.nodeId as string, sessionName: raw.sessionName as string, runtime: raw.runtime, nativeId: raw.nativeId as string };
}
export function sameConversation(a: ExpectedConversation, b: ExpectedConversation): boolean {
  return a.nodeId === b.nodeId && a.sessionName === b.sessionName && a.runtime === b.runtime && a.nativeId === b.nativeId;
}

export function expectedActivity(value: unknown): ExpectedActivity {
  const fields = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  if (typeof fields.eventSeq !== "number" || !Number.isSafeInteger(fields.eventSeq) || fields.eventSeq <= 0
    || typeof fields.occupantGeneration !== "string" || !fields.occupantGeneration.length
    || fields.occupantGeneration.length > 256 || /\s/.test(fields.occupantGeneration)) {
    throw new DeliveryGuardError("invalid_expected_activity", "Expected activity needs a positive eventSeq and a nonempty occupantGeneration without whitespace.");
  }
  return { eventSeq: fields.eventSeq, occupantGeneration: fields.occupantGeneration };
}

export function sameExpectedActivity(a: ExpectedActivity | undefined, b: ExpectedActivity | undefined): boolean {
  return a?.eventSeq === b?.eventSeq && a?.occupantGeneration === b?.occupantGeneration;
}

/** Shared current-native proof for conditional consumers and the plain generation-record route. */
export async function resolveVerifiedConversation(expected: Omit<ExpectedConversation, "nativeId">, registry: SessionRegistry, tmux: TmuxAdapter,
  store: ContextUsageStore | undefined): Promise<{ identity: ExpectedConversation; path: string; generation: string; pane: string; assertCurrent: () => void }> {
  if (!store) unavailable("No native record resolver is available; no conditional input or record is served.");
  const context = registry.findResumeContextByName(expected.sessionName);
  if (!context) unavailable("The expected seat has no registered conversation.");
  if (context.nodeId !== expected.nodeId || context.runtime !== expected.runtime) mismatch("The seat or runtime is no longer the expected one.");
  const occupant = registry.currentOccupantTenure(context.nodeId), binding = registry.getBindingForNode(context.nodeId);
  const proof = new SeatIdentityStore(registry.db).getForNode(context.nodeId);
  if (!occupant || !binding?.tmuxPane || binding.tmuxSession !== expected.sessionName || proof?.verdict !== "verified"
    || proof.sessionName !== expected.sessionName || proof.evidence.registeredPane !== binding.tmuxPane
    || !(Date.parse(proof.observedAt) >= parseSqliteUtcMs(occupant.bootAt))) unavailable("The current occupant/pane identity is unverified.");
  const pane = binding.tmuxPane, generation = occupant.generationUuid;
  const assertCurrent = () => {
    const current = registry.findResumeContextByName(expected.sessionName), bound = registry.getBindingForNode(expected.nodeId);
    if (current?.nodeId !== expected.nodeId || current.runtime !== expected.runtime || bound?.tmuxSession !== expected.sessionName
      || bound.tmuxPane !== pane || registry.currentOccupantTenure(expected.nodeId)?.generationUuid !== generation)
      mismatch("The occupant binding changed while resolving the native conversation.");
  };
  const codexHome = expected.runtime === "codex"
    ? effectiveRuntimeHome(registry.db, expected.nodeId, "codex", process.env.CODEX_HOME || undefined)
    : undefined;
  const threads = codexHome ? new CodexThreadIdResolver({ codexHome }) : nativeDefaultThreads;
  let nativeId: string, recordPath: string | null, rootPid: number | null;
  try {
    rootPid = await tmux.getPanePid(pane);
    if (!rootPid || rootPid !== (proof.evidence.observedPanePid ?? proof.evidence.observedPid)) unavailable("The pane process no longer matches its verified occupant.");
    const processes = await census.list();
    const nativePid = proof.evidence.observedPanePid != null ? proof.evidence.observedPid ?? undefined : undefined;
    const recordedRootStart = proof.evidence.observedPanePidStartedAt
      ?? (proof.evidence.observedPanePid == null || proof.evidence.observedPid === rootPid ? proof.evidence.observedPidStartedAt : undefined);
    const verifiedProcesses: Array<[string, number, string | null | undefined]> = [["pane root", rootPid, recordedRootStart]];
    if (nativePid !== undefined && nativePid !== rootPid) {
      verifiedProcesses.push([
        `native ${expected.runtime === "claude-code" ? "Claude" : "Codex"} process`,
        nativePid,
        proof.evidence.observedPidStartedAt,
      ]);
    }
    for (const [label, verifiedPid, recordedStart] of verifiedProcesses) {
      if (processStartMismatchesVerdict(processes.find((row) => row.pid === verifiedPid), recordedStart)) {
        unavailable(`The pane process no longer matches its verified occupant: its ${label} start time changed since verification.`);
      }
    }
    const chain = verifiedPaneProcessChain(processes, rootPid, expected.runtime, nativePid);
    const deps = {
      getPanePid: async () => rootPid!,
      listProcesses: async (opts?: { fresh?: boolean }) => opts?.fresh ? census.list(opts) : processes,
      readThreadIdByPid: async (pid: number, startedAt?: string) => startedAt ? threads.resolve(pid, startedAt) : undefined,
    };
    if (expected.runtime === "claude-code") {
      const sidecar = store.readSidecar(expected.sessionName);
      const selected = await resolveIdentityVerifiedClaudeRecord({ sessionName: expected.sessionName, generation,
        occupantBootAt: occupant.bootAt, binding, identity: proof, sidecar: sidecar.ok ? sidecar.data : null }, deps,
        file => { try { return statSync(file).isFile(); } catch { return false; } });
      if (!selected.ok) unavailable(selected.reason);
      nativeId = selected.id; recordPath = selected.path;
    } else {
      let verifiedThread: string | undefined, verifiedHome: string | undefined;
      const homes = new Set<string>();
      const selected = await resolveLiveCodexThreadId(pane, { ...deps, readThreadIdByPid: async (pid, startedAt) => {
        if (!startedAt) return undefined;
        const read = await threads.resolveWithHome(pid, startedAt, pid === proof.evidence.observedPid);
        if (read.thread && read.codexHome) homes.add(read.codexHome);
        if (pid === proof.evidence.observedPid) { verifiedThread = read.thread; verifiedHome = read.codexHome; }
        return read.thread;
      } });
      if (!selected.ok) unavailable(selected.reason);
      nativeId = selected.id;
      if (proof.evidence.observedPanePid != null && verifiedThread !== nativeId) unavailable(`The Codex conversation in the pane for '${expected.sessionName}' isn't the one its verified process owned, so no generation record is served.`);
      const recordHome = verifiedHome ?? (homes.size === 1 ? [...homes][0] : undefined);
      if (!recordHome) unavailable("The current native process's record home could not be established.");
      recordPath = store.readCodexTranscriptPath(nativeId, recordHome);
    }
    assertCurrent();
    if (await tmux.getPanePid(pane) !== rootPid) mismatch("The pane process changed during native resolution.");
    const closingProcesses = await census.list({ fresh: true });
    if (verifiedPaneProcessChain(closingProcesses, rootPid, expected.runtime, nativePid) !== chain) {
      mismatch("The pane process changed during native resolution.");
    }
    assertCurrent();
  } catch (error) {
    if (error instanceof DeliveryGuardError) throw error;
    unavailable(`Native identity could not be resolved: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!recordPath!) unavailable("The current native record is unavailable.");
  return { identity: { ...expected, nativeId: nativeId! }, path: recordPath!, generation, pane, assertCurrent };
}

/** Opt-in consumer check; a registry resume token alone never authorizes the operation. */
export async function resolveExpectedConversation(expected: ExpectedConversation, registry: SessionRegistry, tmux: TmuxAdapter,
  store: ContextUsageStore | undefined): ReturnType<typeof resolveVerifiedConversation> {
  const current = await resolveVerifiedConversation(expected, registry, tmux, store);
  if (current.identity.nativeId !== expected.nativeId) mismatch("The current native conversation differs from the expected original.");
  current.assertCurrent();
  return current;
}
