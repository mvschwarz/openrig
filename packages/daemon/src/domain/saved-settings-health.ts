import type Database from "better-sqlite3";
import { lstartToMinTs } from "./codex-thread-id.js";
import type { HealthDetectorObservation, HealthObservationSource } from "./health-detectors.js";
import { adaptOccupantModelEvidence, boundHealthEvidence, deriveHealthSourceFreshness, type HealthEvidenceReference } from "./health-projection.js";
import type { ModelObservation } from "./model-divergence/current-model-reader.js";
import { modelsMatch } from "./model-divergence/model-divergence-monitor.js";
import {
  codexProcessArgv, listNativeProcessesOrThrow, observeClaudePaneRuntime, observeCodexPaneProcess, processArgv,
  type NativeProcessRow,
} from "./native-process-lineage.js";
import { emittedEffortFromArgv, resolveSeatEffort } from "./seat-effort.js";
import type { SessionRegistry } from "./session-registry.js";
import { isUnmappedClaudeSelector } from "./spec-validation-advisory.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";

const FRESHNESS_SECONDS = 600;

type Setting = "model" | "effort";
type Finding = Extract<HealthDetectorObservation, { kind: "saved-setting" }>;

/** One saved setting of one running Claude Code or Codex seat. */
interface SavedSetting {
  setting: Setting;
  saved: string;
  rigId: string;
  nodeId: string;
  nodeCreatedAt: string;
  runtime: "claude-code" | "codex";
  sessionId: string;
  sessionName: string;
}

interface LaunchedProcess {
  pid: number;
  startedAt: string;
  startSeconds: number;
  argv: string[] | null;
}

interface Deps {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  tmux: { getPanePid(target: string): Promise<number | null> };
  /** The current occupants' newest recorded models, in the order asked. */
  observeModels: (nodes: Array<{ nodeId: string; canonicalSessionName: string; runtime: string; sessionStatus: string }>) => Promise<ModelObservation[]>;
  listProcesses?: () => NativeProcessRow[] | Promise<NativeProcessRow[]>;
  now?: () => Date;
}

/**
 * A running seat whose launch doesn't match what's saved for it: the effort flag its process was started with, or
 * the model that has answered since that start. A setting not shown to predate the process is waiting for the next
 * launch and isn't compared. Health reads are synchronous, so refresh() does the process and record reads and read()
 * returns what it last found. A read that can't be made keeps the earlier finding, which goes stale, rather than
 * reporting the seat as matching.
 */
export class SavedSettingsHealthSource implements HealthObservationSource {
  readonly name = "saved-settings";
  readonly detectors = ["seat.saved-setting-mismatch"];
  private findings = new Map<string, { setting: SavedSetting; launched: LaunchedProcess; finding: Finding }>();
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: Deps) {}

  startPolling(intervalMs: number): void {
    if (this.timer) return;
    const pass = () => void this.refresh().catch((error) => console.warn(`saved-settings health check failed: ${(error as Error).message}`));
    this.timer = setInterval(pass, intervalMs);
    this.timer.unref();
    pass();
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  refresh(): Promise<void> {
    return (this.running ??= this.check().finally(() => { this.running = null; }));
  }

  read(): HealthDetectorObservation[] {
    // A seat that stopped, was replaced or had the setting changed since the last check drops out at once.
    const current = new Map(this.savedSettings().map((setting) => [key(setting), setting.saved]));
    const evaluatedAt = this.evaluatedAt();
    return [...this.findings]
      .filter(([id, entry]) => current.get(id) === entry.setting.saved)
      .map(([, { finding }]) => ({
        ...finding,
        source: {
          ...finding.source,
          freshness: deriveHealthSourceFreshness({ evaluatedAt, newestSourceAt: finding.lastObservedAt, maxAgeSeconds: FRESHNESS_SECONDS }),
        },
      }));
  }

  private async check(): Promise<void> {
    const settings = this.savedSettings();
    // One process listing serves every seat in the pass.
    let rows: Promise<NativeProcessRow[]> | null = null;
    const listProcesses = () => (rows ??= Promise.resolve((this.deps.listProcesses ?? listNativeProcessesOrThrow)()));
    const processes = new Map<string, LaunchedProcess | null>();
    for (const setting of settings) {
      if (!processes.has(setting.nodeId)) processes.set(setting.nodeId, await this.launched(setting, listProcesses));
    }
    const modelSeats = settings.filter((setting) => setting.setting === "model" && processes.get(setting.nodeId));
    let models: ModelObservation[] = [];
    if (modelSeats.length > 0) {
      try {
        models = await this.deps.observeModels(modelSeats.map((seat) => ({
          nodeId: seat.nodeId, canonicalSessionName: seat.sessionName, runtime: seat.runtime, sessionStatus: "running",
        })));
      } catch { models = []; }
    }
    const modelByNode = new Map(modelSeats.map((seat, index) => [seat.nodeId, models[index]]));

    const next: typeof this.findings = new Map();
    for (const setting of settings) {
      const id = key(setting);
      const earlier = this.findings.get(id);
      const kept = earlier?.setting.saved === setting.saved ? earlier : undefined;
      const launched = processes.get(setting.nodeId);
      if (!launched) {
        if (kept) next.set(id, kept);
        continue;
      }
      if (!this.savedBefore(setting, launched.startSeconds)) continue;
      const sameProcess = kept?.launched.pid === launched.pid && kept.launched.startedAt === launched.startedAt;
      const result = setting.setting === "effort"
        ? this.compareEffort(setting, launched)
        : this.compareModel(setting, launched, modelByNode.get(setting.nodeId));
      if (result === "unknown") {
        if (kept && sameProcess) next.set(id, kept);
      } else if (result !== "matches") {
        next.set(id, { setting, launched, finding: result });
      }
    }
    this.findings = next;
  }

  private savedSettings(): SavedSetting[] {
    const rows = this.deps.db.prepare(`
      SELECT n.id AS nodeId, n.rig_id AS rigId, n.created_at AS nodeCreatedAt, n.runtime AS runtime, n.model AS model, n.effort AS effort,
             n.effort_choice AS effortChoice, s.id AS sessionId, s.session_name AS sessionName
        FROM nodes n
        JOIN sessions s ON s.id = (SELECT latest.id FROM sessions latest WHERE latest.node_id = n.id ORDER BY latest.id DESC LIMIT 1)
       WHERE s.status = 'running' AND n.runtime IN ('claude-code', 'codex')
    `).all() as Array<{ nodeId: string; rigId: string; runtime: "claude-code" | "codex"; model: string | null; effort: string | null; effortChoice: string | null; nodeCreatedAt: string; sessionId: string; sessionName: string }>;
    return rows.flatMap(({ model, effort, effortChoice, ...seat }) => {
      const settings: SavedSetting[] = [];
      const savedEffort = resolveSeatEffort({ effort, effortChoice }).effective;
      if (savedEffort) settings.push({ ...seat, setting: "effort", saved: savedEffort });
      const savedModel = model?.trim();
      if (savedModel && !(seat.runtime === "claude-code" && isUnmappedClaudeSelector(savedModel))) {
        settings.push({ ...seat, setting: "model", saved: savedModel });
      }
      return settings;
    });
  }

  private async launched(seat: SavedSetting, listProcesses: () => Promise<NativeProcessRow[]>): Promise<LaunchedProcess | null> {
    const binding = this.deps.sessionRegistry.getBindingForNode(seat.nodeId);
    const target = binding?.tmuxPane ?? binding?.tmuxSession;
    if (!target) return null;
    const observe = seat.runtime === "codex" ? observeCodexPaneProcess : observeClaudePaneRuntime;
    const row = (await observe({ target, tmux: this.deps.tmux, listProcesses, ...(seat.runtime === "codex" ? { requireArgv: true } : {}) }))?.process;
    const startSeconds = lstartToMinTs(row?.startedAt);
    if (!row?.startedAt || startSeconds === undefined) return null;
    return { pid: row.pid, startedAt: row.startedAt, startSeconds, argv: seat.runtime === "codex" ? codexProcessArgv(row) : processArgv(row.command) };
  }

  /**
   * Whether the saved value is shown to predate the process: the latest set-model or set-effort, or, for an authored
   * value that was never changed that way, the node's creation. `ps lstart` has no sub-second part, so a save in the
   * start second isn't ordered.
   */
  private savedBefore(setting: SavedSetting, startSeconds: number): boolean {
    const row = this.deps.db.prepare("SELECT created_at FROM events WHERE node_id = ? AND type = ? ORDER BY seq DESC LIMIT 1")
      .get(setting.nodeId, setting.setting === "effort" ? "node.effort_changed" : "node.model_changed") as { created_at: string } | undefined;
    const savedAt = Math.max(parseSqliteUtcMs(setting.nodeCreatedAt), row ? parseSqliteUtcMs(row.created_at) : 0);
    return Math.floor(savedAt / 1000) < startSeconds;
  }

  /** The same comparison `rig seat effort` reports as `matchesSaved`. */
  private compareEffort(setting: SavedSetting, launched: LaunchedProcess): Finding | "matches" | "unknown" {
    if (!launched.argv) return "unknown";
    const flag = emittedEffortFromArgv(setting.runtime, launched.argv);
    const sent = flag.flag === "present" ? flag.value : null;
    if (sent === setting.saved) return "matches";
    const checkedAt = this.evaluatedAt();
    return this.finding(setting, launched, sent, {
      type: "occupant-effort", sourceOrder: 0, observedAt: checkedAt, nodeId: setting.nodeId,
      occupantGeneration: this.generation(setting), runtime: setting.runtime, effort: sent, pid: launched.pid,
    });
  }

  private compareModel(setting: SavedSetting, launched: LaunchedProcess, read: ModelObservation | undefined): Finding | "matches" | "unknown" {
    if (read?.status !== "observed" || !read.model || !read.observedAt) return "unknown";
    // A resumed conversation keeps the earlier launch's turns; only one since this process started speaks for it.
    if (!(Math.floor(Date.parse(read.observedAt) / 1000) > launched.startSeconds)) return "unknown";
    if (modelsMatch(setting.saved, read.model, setting.runtime)) return "matches";
    return this.finding(setting, launched, read.model, adaptOccupantModelEvidence({
      sourceOrder: 0, observedAt: read.observedAt, nodeId: setting.nodeId,
      occupantGeneration: this.generation(setting), runtime: setting.runtime, model: read.model,
    }));
  }

  private finding(setting: SavedSetting, launched: LaunchedProcess, observed: string | null, evidence: HealthEvidenceReference): Finding {
    const checkedAt = this.evaluatedAt();
    const startedAt = new Date(launched.startSeconds * 1000).toISOString();
    return {
      kind: "saved-setting",
      episodeKey: `${setting.sessionId}:${setting.setting}`,
      scope: { type: "seat", rigId: setting.rigId, seatId: setting.nodeId },
      episodeStartedAt: startedAt,
      lastObservedAt: checkedAt,
      setting: setting.setting,
      sessionName: setting.sessionName,
      saved: setting.saved,
      observed,
      source: boundHealthEvidence([evidence], {
        source: evidence.type,
        startedAt,
        endedAt: checkedAt,
        limit: 1,
        // The window is the running process's lifetime; nothing within it is dropped.
        retentionSeconds: Math.max(1, Math.ceil((Date.parse(checkedAt) - Date.parse(startedAt)) / 1000)),
      }, deriveHealthSourceFreshness({ evaluatedAt: checkedAt, newestSourceAt: checkedAt, maxAgeSeconds: FRESHNESS_SECONDS })),
    };
  }

  private generation(setting: SavedSetting): string | null {
    return this.deps.sessionRegistry.currentOccupantTenure(setting.nodeId)?.generationUuid ?? null;
  }

  private evaluatedAt(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }
}

function key(setting: SavedSetting): string {
  return `${setting.sessionId}:${setting.setting}`;
}
