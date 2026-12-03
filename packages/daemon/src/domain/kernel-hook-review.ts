import { listNamedSessionPanes } from "../adapters/session-pane-lookup.js";
import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { resolveCurrentSessionAddress } from "./session-registry.js";
import { assessNativeResumeProbe } from "./native-resume-probe.js";
import { verifyCodexPaneProcess, type NativeProcessLister } from "./native-process-lineage.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import type { StructuralObservation } from "./seat-structural-activity-service.js";

export interface HookReviewObservation {
  destination: string;
  episode: string;
  state: "blocked" | "clear" | "unknown";
  observedAt: string;
}

/** Existing cached evidence only; candidate selection never captures a pane. */
export function cachedHookReviewCandidates(deps: {
  db: Database.Database;
  getSeatState?: (nodeId: string) => Pick<ArbitratedSeatState, "needsInput"> | null | undefined;
  getStructuralActivity?: (sessionName: string) => Pick<StructuralObservation, "reason"> | null | undefined;
}): string[] {
  const rows = deps.db.prepare(`SELECT n.id, b.tmux_session FROM nodes n JOIN rigs r ON r.id = n.rig_id
    JOIN bindings b ON b.node_id = n.id WHERE n.runtime = 'codex' AND r.archived_at IS NULL
    AND b.attachment_type = 'tmux' AND b.tmux_session IS NOT NULL`).all() as Array<{ id: string; tmux_session: string }>;
  return rows.filter(row => {
    const state = deps.getSeatState?.(row.id);
    return (state?.needsInput.count ?? 0) > 0 && state?.needsInput.reason === "hook_trust_gate"
      || deps.getStructuralActivity?.(row.tmux_session)?.reason === "hook_trust_gate";
  }).map(row => row.tmux_session);
}

/** Read-only, visible-screen evidence for managed Codex seats. No stored
 * startup error, generic attention flag or scrollback can start an alert. */
export function makeKernelHookReviewReader(deps: {
  db: Database.Database;
  tmux: Pick<TmuxAdapter, "listPanes" | "readAllPaneProcesses" | "capturePaneScreen" | "getPanePid"> & Partial<Pick<TmuxAdapter, "listSessionPanes">>;
  listProcesses?: NativeProcessLister;
  now?: () => Date;
}): (destinations?: readonly string[]) => Promise<HookReviewObservation[]> {
  return async destinations => {
    if (destinations?.length === 0) return [];
    const selection = destinations ? ` AND b.tmux_session IN (${destinations.map(() => "?").join(",")})` : "";
    const rows = deps.db.prepare(`SELECT b.id AS bindingId, b.node_id AS nodeId, b.tmux_session AS destination,
        b.tmux_pane AS pane, s.id AS sessionId
      FROM bindings b JOIN nodes n ON n.id = b.node_id JOIN rigs r ON r.id = n.rig_id
      JOIN sessions s ON s.node_id = n.id AND s.session_name = b.tmux_session
      WHERE n.runtime = 'codex' AND r.archived_at IS NULL AND b.attachment_type = 'tmux'
        AND b.tmux_pane IS NOT NULL AND s.id = (SELECT latest.id FROM sessions latest
          WHERE latest.node_id = n.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
        AND s.status NOT IN ('stopped','exited','detached','superseded')${selection}`).all(...(destinations ?? [])) as Array<{
          bindingId: string; nodeId: string; destination: string; pane: string; sessionId: string;
        }>;
    const observations: HookReviewObservation[] = [];
    for (const row of rows) {
      let state: HookReviewObservation["state"] = "unknown";
      let pid: number | null = null;
      try {
        const owner = resolveCurrentSessionAddress(deps.db, row.destination);
        if (owner?.nodeId !== row.nodeId || owner.sessionId !== row.sessionId) throw new Error("not a current unambiguous binding");
        const before = await listNamedSessionPanes(deps.tmux, row.destination, true);
        if (before.some(p => p.id === row.pane)) {
          const process = (await deps.tmux.readAllPaneProcesses())?.get(row.pane);
          pid = process?.pid ?? null;
          if (!pid || process?.dead !== false) throw new Error("native pane is not positively live Codex");
          const proofInput = { target: row.pane, tmux: deps.tmux, listProcesses: deps.listProcesses };
          const native = process.command === "codex" ? null : await verifyCodexPaneProcess(proofInput);
          if (process.command !== "codex" && native?.panePid !== pid) throw new Error("native pane is not positively live Codex");
          const screen = await deps.tmux.capturePaneScreen(row.pane);
          // A stable launcher PID alone cannot exclude a replaced Codex child during capture.
          const currentNative = native ? await verifyCodexPaneProcess(proofInput) : null;
          const after = await listNamedSessionPanes(deps.tmux, row.destination, true);
          const current = deps.db.prepare("SELECT id, tmux_session, tmux_pane FROM bindings WHERE node_id = ?").get(row.nodeId) as
            { id: string; tmux_session: string; tmux_pane: string } | undefined;
          const session = resolveCurrentSessionAddress(deps.db, row.destination);
          const currentProcess = (await deps.tmux.readAllPaneProcesses())?.get(row.pane);
          if (currentProcess?.pid === pid && currentProcess.dead === false && currentProcess.command === process.command
            && (!native || (currentNative?.panePid === pid && currentNative.fingerprint === native.fingerprint)) && after.some(p => p.id === row.pane)
            && current?.id === row.bindingId && current.tmux_session === row.destination && current.tmux_pane === row.pane
            && session?.sessionId === row.sessionId && session.nodeId === row.nodeId && screen !== null) {
            const probe = assessNativeResumeProbe({ runtime: "codex", paneCommand: currentProcess.command, paneContent: screen,
              codexProcessVerified: native !== null });
            state = probe.code === "hook_trust_gate" ? "blocked" : probe.status === "resumed" ? "clear" : "unknown";
          }
        }
      } catch { /* Unavailable or changed observations neither ask nor resolve. */ }
      observations.push({ destination: row.destination, episode: `${row.bindingId}:${row.sessionId}:${row.pane}:${pid ?? "unknown"}`,
        state, observedAt: (deps.now ?? (() => new Date()))().toISOString() });
    }
    return observations;
  };
}
