import { readFileSync, mkdirSync, unlinkSync, existsSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { writeTextAtomically } from "./atomic-text-write.js";
import { join, dirname, resolve, isAbsolute, normalize } from "node:path";
import { DEFAULT_QUEUE_WAIT_MAX_SECONDS, QUEUE_WAIT_MAX_SECONDS_KEY, validateQueueWaitCeiling } from "@openrig/daemon/queue-wait-settings";
import {
  getDefaultOpenRigPath,
  readOpenRigEnv,
  userHome,
} from "./openrig-compat.js";

function seatScaleRigListConstraint(raw: string): void {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === "string" && item.trim().length > 0)) {
    throw new TypeError("Expected a JSON array of nonempty rig names");
  }
}

// User Settings v0 — extends the existing ConfigStore with new namespaces
// (workspace.*, files.*, progress.*) without changing the existing 5
// daemon/db/transcripts keys' behavior. Storage stays single-source-of-
// truth at ~/.openrig/config.json. Resolution stays env > file > default.

export interface RiggedConfig {
  specs: { builtinsVisible: boolean };
  /** claudeSideload (#3245): false for a Claude login whose managed settings set disableSideloadFlags. Daemon-read. */
  launch: { nonInterruptive: boolean; codexLoginShell: boolean; claudeSideload: boolean };
  daemon: { port: number; host: string; dbConflict?: "warn" | "stop"; seatPollIntervalMs?: number; identityPollIntervalMs?: number; startReadinessWaitSeconds?: number; queueWaitMaxSeconds?: number; allowedHosts?: string; allowedOrigins?: string; slowOperationsMaxBytes?: number; slowOperationsBackups?: number };
  // OPR.0.4.6.MH1 FR-1 — the persisted host-selection pointer.
  // OPR.0.4.6.MH1 FR-4 — the own-host display name (default "localhost").
  host: { selected: string; name: string };
  db: { path: string };
  transcripts: {
    enabled: boolean;
    path: string;
    // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
    // SC-29 EXCEPTION #4 declared in pre-release ACK §5: same allowlist
    // shape as the Phase 4 / Phase 5 prior exceptions.
    lines: number;
    pollIntervalSeconds: number;
  };
  // User Settings v0 — workspace paths.
  // Explicit operator selection; unset delegates human discovery to the registry.
  workspace: {
    root: string;
    slicesRoot: string;
    steeringPath: string;
    specsRoot: string;
    projectsRoot: string;
    catalogPath: string;
    operatorSeatName: string;
  };
  // OPR.0.5.3.6 D1 — the TOPOLOGY tree root (the other tree: instance at its
  // top, rigs/<rig>/seats/<seat> beneath). Twin of the daemon settings-store.
  topology: {
    root: string;
  };
  // OPR.0.5.9.5 Wave B — the addressable context library root (`rig context add`
  // installs here). The removed packsRoot shape is refused, never bridged.
  context: {
    root: string;
    systemWorld: string;
  };
  skills: {
    root: string;
    // OPR.0.7.0.13 (router): the person's recorded yes to the one-line seat-skills bootstrap.
    routerLine: { enabled: boolean };
    // openrig-core skills this machine leaves out of its vendored plugin copy (comma-separated ids).
    coreLeaveOut: string;
  };
  onboarding: {
    defaultPack: {
      enabled: boolean;
    };
  };
  health: {
    contextPressure: {
      warningPercent: number;
      criticalPercent: number;
    };
  };
  // User Settings v0 — UEP env-var graduation.
  // Values are stored as raw named-pair strings ("name:/abs/path,...")
  // matching the OPENRIG_FILES_ALLOWLIST / OPENRIG_PROGRESS_SCAN_ROOTS
  // formats; decoded helpers (parseNamedPairs) turn them into structured
  // arrays.
  files: {
    allowlist: string;
    /** The local Studio Files service's unix socket: the roots it serves are saved and versioned through it. "" = none. */
    studioSocket: string;
  };
  progress: {
    scanRoots: string;
  };
  // Preview Terminal v0 (PL-018) — UI-side preferences for the live
  // terminal preview pane.
  /** Studio's daily Press reminders; the daemon reads it at every Studio start. */
  press: { enabled: boolean };
  ui: {
    /** Serve the web UI and its terminal WebSocket. Off by default; the daemon reads it at start. */
    enabled: boolean;
    /** TUI topology: read a remote rig's seats through this daemon instead of the refusal hint. */
    topologyRemoteSeats: boolean;
    timezone: string;
    terminal: { maxLiveTerminals: number };
    preview: {
      refreshIntervalSeconds: number;
      maxPins: number;
      defaultLines: number;
    };
  };
  recovery: {
    autoDriveProviderPrompts: boolean;
    providerAuthEnvAllowlist: string;
  };
  // V1 attempt-3 Phase 4 — Advisor / Operator rail icon V1 placeholders
  // per universal-shell.md L82–L84. SC-29 EXCEPTION: allowlist-only
  // additions (no schema migrations / new endpoints / event types).
  agents: {
    advisorSession: string;
    operatorSession: string;
  };
  // V1 attempt-3 Phase 5 P5-3 — For You feed subscription toggles per
  // for-you-feed.md L144–L151. SC-29 EXCEPTION declared in Phase 5
  // dispatch ACK §5 DRIFT P5-D2: same scope as Phase 4 (allowlist-only;
  // no migrations / new endpoints / event types).
  feed: {
    subscriptions: {
      actionRequired: boolean;
      approvals: boolean;
      shipped: boolean;
      progress: boolean;
      auditLog: boolean;
    };
  };
  // Runtime launch settings and the Codex hooks feature flag.
  runtime: {
    readinessTimeoutSeconds: number;
    codex: {
      hooksEnabled: boolean;
      prereviewWindowSeconds: number;
    };
  };
  // Slice 27 — Claude auto-compaction policy. Operator-configurable
  // pre-compaction trigger: when a Claude seat's context usage crosses
  // `thresholdPercent`, daemon sends a pre-compact prep prompt, then
  // sends /compact via SessionTransport and passes `compactInstruction`
  // as slash-command args for the actual compaction phase. The existing
  // PreCompact hook records `messageInline` plus contents of
  // `messageFilePath` alongside the standard restore-instructions in
  // the post-compact marker/context. The daemon then sends
  // `postRestoreAuditInstruction` as the editable read-depth nudge.
  //
  // Defaults: opt-in default-off (enabled=false). The compaction
  // instruction ships as inline text. The post-compaction restore prompt
  // defaults to loading the canonical restore skill plus a user-owned
  // extra instruction file path for mission-specific reading lists.
  policies: {
    seatScale: { enabled: boolean; observe: boolean; idleThresholdMinutes: number; maxReapsPer24h: number; onDemandQuietSeconds: number; protectedRigs: string; optInRigs: string };
    claudeCompaction: {
      preparationRoot: string;
      enabled: boolean;
      thresholdPercent: number;
      preCompactInstruction: string;
      compactInstruction: string;
      messageInline: string;
      messageFilePath: string;
      postRestoreAuditInstruction: string;
      postRestoreAuditMode: string;
      liveConversationMaxDelayMinutes: number;
    };
    idleGateQitem: {
      scanIntervalSeconds: number;
      activeWakeIntervalSeconds: number;
      autoRegister: string;
      optInSessions: string;
    };
  };
  snapshots: {
    periodic: {
      enabled: boolean;
      intervalSeconds: number;
      retentionKeep: number;
    };
  };
  // OPR.0.4.6.02 S1 — inner-tmux status-bar default at session launch.
  // Static boolean (default off), lockstep with the daemon settings-store
  // twin. Consumed by the daemon NodeLauncher; the CLI carries it for the
  // `rig config get/set terminal.status_bar` surface + twin parity.
  terminal: {
    statusBar: boolean;
    /** Applied at daemon startup; a live previous server is retained until drained. */
    tmuxServer: "inherit" | "isolated";
    /** Rows of tmux scrollback per pane; `rig setup` writes it into the managed `~/.tmux.conf` block. */
    historyLimit: number;
    fixedGeometry: boolean;
    inheritTmuxEnvironment: boolean;
    /** macOS `--window` launcher app: unset keeps automatic detection; ghostty, terminal, or iterm2 wins over it. */
    macosApp: "" | "ghostty" | "terminal" | "iterm2";
  };
  // Slice 15 (OPR.0.7.0.15) — the ONE switch for compact command-output
  // defaults (default off: today's output). Read by the CLI only; the daemon
  // settings-store twin keeps the two registries in lockstep.
  output: {
    compact: boolean;
    /** With compact on, how many peers `rig whoami --json` lists (edge peers first). */
    whoamiPeers: number;
    /** Optional recap paths shown on rebuild; 0 keeps the full list. */
    rebuildRecaps: number;
  };
  // Slice 01 (OPR.0.7.0.1) — Codex and Claude usage windows in the provider view (default
  // off). Read by the daemon; the CLI key is the lockstep twin.
  provider: {
    usageWindows: boolean;
    /** The providers the person chose at rig setup --providers ("claude", "codex" or "claude,codex"); "" when none was recorded. */
    selected: string;
  };
  bundle: { servicesEnabled: boolean };
  // Slice 02 (OPR.0.7.0.2) — Pi seats report model-priced cost from persisted session entries
  // (default off). Read by the daemon at Pi launch; the CLI key is the lockstep twin.
  usage: {
    piCostFacts: boolean;
    piOpenRouterCharge: boolean;
  };
  // A verified Claude Code or Codex send reports on input-box evidence (default off). Read by the daemon at
  // each such send; the CLI key is the lockstep twin. localUserGuard is the optional CLI-side Mac check.
  transport: {
    verifyInputBox: boolean;
    localUserGuard: boolean;
    retryEnabled: boolean;
    retryBaseMs: number;
    retryCapMs: number;
    retryAttempts: number;
    // Whether an ordinary send or work notice reaches a seat whose prompt holds a person's draft (default deliver; refuse opts out).
    draftDelivery: "refuse" | "deliver";
  };
  // Slice 22 (OPR.0.7.2.22) — typed decisions (OpenRouter + Jev), off until enabled; read by the
  // invoking rig process. templateDir holds optional <name>.yaml templates. Lockstep with the daemon twin.
  decisions: {
    enabled: boolean;
    consumers: string;
    templateDir: string;
  };
  // rig acp serve's receiver when --to isn't given (an ACP registry launch has no args). Lockstep with the daemon twin.
  acp: { to: string };
  // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs (twin of the daemon
  // settings-store): enabled + the four bounded numeric tunables.
  retention: {
    enabled: boolean;
    recapsKeep: number;
    transitionsDays: number;
    watchdogDays: number;
    usageSamplesDays: number;
    watchdogKeepPerJob: number;
    streamDays: number;
    streamMaxItems: number;
    execRunEventsDays: number;
    eventsDays: number;
    closedContentDays: number;
    closedMetadataDays: number;
    sendLogTextDays: number;
    erasureLedger: string;
    batchSize: number;
  };
  // S04 (OPR.0.5.5.4) — pickup-receipt stall threshold (twin of the daemon settings-store).
  // S02 (OPR.0.5.5.2) — standing-stuck-sweep cadence + unclaimed-obligation age (same twin).
  queue: {
    pickupStallThresholdMinutes: number;
    stuckSweepIntervalSeconds: number;
    stuckSweepUnclaimedAgeMinutes: number;
    stuckSweepMaxRowsPerPass: number;
    wakeRetryIntervalSeconds: number;
    wakeRetryCap: number;
    wakeUnconfirmedWindowMinutes: number;
    wakeSwapGraceSeconds: number;
    wakeHumanRung: string;
  };
  // Issue #1856 — stream intake setting
  stream: {
    intake: string;
  };
}

const DEFAULT_WORKSPACE_ROOT = getDefaultOpenRigPath("workspace");

/** OPR.0.5.3.6 — twin of the daemon settings-store helper. The LEGACY topology
 *  location, kept readable (advisory-emitting fallback) so pre-convention rigs
 *  migrate instead of flag-daying. Resolves where legacy code ACTUALLY wrote —
 *  the codex adapter's shared-docs precedent (OPENRIG_SHARED_DOCS_ROOT env,
 *  else the literal ~/.openrig/shared-docs), NOT $OPENRIG_HOME: boxes with a
 *  non-default home still carry their legacy tree at ~/.openrig/shared-docs.
 *  This is the ONE CLI home for the literal; walkers import it and carry none. */
export function resolveLegacyTopologyRigsRoot(): string {
  const sharedDocsRoot = process.env["OPENRIG_SHARED_DOCS_ROOT"]?.trim()
    || join(userHome(), ".openrig", "shared-docs");
  return join(sharedDocsRoot, "rigs");
}

const DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Are About To Compact\" protocol. Create or update the mental-model restore map before compaction. If you are in the middle of a tiny atomic step, finish that step first; otherwise this preparation is the next priority.";

const DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION = "";

const DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Just Compacted\" protocol.";

const DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"Required Read-Depth Audit\" protocol.";

const DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH = getDefaultOpenRigPath(
  "compaction/post-compact-extra.md",
);

const DEFAULTS = {
  launch: { nonInterruptive: false, codexLoginShell: false, claudeSideload: true },
  daemon: { port: 7433, host: "127.0.0.1", dbConflict: "warn", seatPollIntervalMs: 1000, identityPollIntervalMs: 5000, startReadinessWaitSeconds: 180, queueWaitMaxSeconds: DEFAULT_QUEUE_WAIT_MAX_SECONDS, allowedHosts: "", allowedOrigins: "", slowOperationsMaxBytes: 1048576, slowOperationsBackups: 3 },
  // OPR.0.4.6.MH1 FR-1 — "local" ≡ no remote selection (LOCAL_HOST_ID).
  // FR-4 — own-host display name; default "localhost" (PRD-named).
  host: { selected: "local", name: "localhost" },
  db: { path: getDefaultOpenRigPath("openrig.sqlite") },
  transcripts: { enabled: true, path: getDefaultOpenRigPath("transcripts"), lines: 1000, pollIntervalSeconds: 2 },
  workspace: {
    root: DEFAULT_WORKSPACE_ROOT,
    slicesRoot: "",
    steeringPath: "",
    specsRoot: "",
    projectsRoot: "",
    catalogPath: "",
    // No synthetic username-based human address.
    operatorSeatName: "",
  },
  // OPR.0.5.3.6 D1 — derived under the OpenRig home, never a shared-docs literal.
  topology: { root: getDefaultOpenRigPath("topology") },
  // OPR.0.5.9.5 Wave B — canonical addressable context library.
  context: { root: getDefaultOpenRigPath("context"), systemWorld: "default" },
  specs: { builtinsVisible: true },
  skills: { root: getDefaultOpenRigPath("skills"), routerLine: { enabled: false }, coreLeaveOut: "" },
  onboarding: { defaultPack: { enabled: true } },
  health: { contextPressure: { warningPercent: 95, criticalPercent: 99 } },
  files: { allowlist: "", studioSocket: "" },
  progress: { scanRoots: "" },
  studio: { environmentFile: "" },
  press: { enabled: true },
  ui: {
    enabled: true,
    topologyRemoteSeats: false,
    timezone: "America/Los_Angeles",
    // The daemon store leaves its own resolver value unset for this key and the web
    // client falls back to 2 (settings-browser names that fallback), so the CLI reports
    // the same effective default rather than inventing a third answer.
    terminal: { maxLiveTerminals: 2 },
    preview: {
      refreshIntervalSeconds: 3,
      maxPins: 4,
      defaultLines: 50,
    },
  },
  recovery: {
    autoDriveProviderPrompts: false,
    providerAuthEnvAllowlist: "",
  },
  // V1 Phase 4 — Advisor default per universal-shell.md L83;
  // Operator default empty per L84 ("not configured").
  agents: {
    advisorSession: "advisor-lead@kernel",
    operatorSession: "",
  },
  // V1 Phase 5 P5-3 — feed subscription defaults per for-you-feed.md
  // L144–L151. action_required forced ON in UI (load-bearing
  // human-gate items per L145; cannot be disabled); approvals/
  // shipped/progress default ON; audit_log default OFF (verbose;
  // opt-in for triage runs).
  feed: {
    subscriptions: {
      actionRequired: true,
      approvals: true,
      shipped: true,
      progress: true,
      auditLog: false,
    },
  },
  // Runtime readiness keeps the existing 30-second default; Codex hooks stay on.
  runtime: {
    readinessTimeoutSeconds: 30,
    codex: {
      hooksEnabled: true,
      prereviewWindowSeconds: 0,
    },
  },
  // Slice 27 — opt-in default-off. Threshold default 80% per spec.
  policies: {
    seatScale: { enabled: false, observe: true, idleThresholdMinutes: 240, maxReapsPer24h: 12, onDemandQuietSeconds: 120, protectedRigs: '["coordination"]', optInRigs: "[]" },
    claudeCompaction: {
      preparationRoot: "",
      enabled: false,
      thresholdPercent: 80,
      preCompactInstruction: DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION,
      compactInstruction: DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION,
      messageInline: DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION,
      messageFilePath: DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH,
      postRestoreAuditInstruction: DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION,
      postRestoreAuditMode: "separate",
      liveConversationMaxDelayMinutes: 0,
    },
    idleGateQitem: {
      scanIntervalSeconds: 60,
      activeWakeIntervalSeconds: 900,
      autoRegister: "off",
      optInSessions: "",
    },
  },
  snapshots: {
    periodic: {
      enabled: true,
      intervalSeconds: 300,
      retentionKeep: 10,
    },
  },
  // OPR.0.4.6.02 S1 — inner-tmux status bar OFF at launch by default.
  terminal: {
    statusBar: false,
    tmuxServer: "inherit",
    historyLimit: 10000,
    fixedGeometry: false,
    inheritTmuxEnvironment: false,
    macosApp: "",
  },
  // Slice 15 — compact command-output defaults OFF until the switch is on.
  output: {
    compact: false,
    whoamiPeers: 8,
    rebuildRecaps: 3,
  },
  // Slice 01 — Codex usage windows OFF until the switch is on.
  provider: {
    usageWindows: false,
    selected: "",
  },
  bundle: { servicesEnabled: false },
  // Slice 02 — Pi cost facts OFF until the switch is on.
  usage: {
    piCostFacts: false,
    piOpenRouterCharge: false,
  },
  // Input-box evidence for verified sends OFF until the switch is on.
  transport: {
    verifyInputBox: false,
    localUserGuard: false,
    retryEnabled: true,
    retryBaseMs: 1_000,
    retryCapMs: 30_000,
    retryAttempts: 6,
    draftDelivery: "deliver",
  },
  // Slice 22 — typed decisions OFF, no consumers, shipped templates only.
  decisions: {
    enabled: false,
    consumers: "",
    templateDir: "",
  },
  // No ACP receiver: rig acp serve needs --to until one is set.
  acp: { to: "" },
  // Issue #1856 — stream intake default queue.worker; read live by the stream intake coordinator.
  stream: {
    intake: "queue.worker",
  },
  // OPR.0.4.6.FS-1 W2 — retention defaults (twin of daemon getDefaultValue).
  retention: {
    enabled: true,
    recapsKeep: 0,
    transitionsDays: 30,
    watchdogDays: 14,
    // Usage samples age out after this many days; the daemon's own default.
    usageSamplesDays: 14,
    watchdogKeepPerJob: 50,
    streamDays: 30,
    streamMaxItems: 20000,
    // #4903: exec run events, removed this many days after the run's outcome; 0 keeps them.
    execRunEventsDays: 30,
    eventsDays: 0,
    closedContentDays: 0,
    closedMetadataDays: 0,
    sendLogTextDays: 90,
    erasureLedger: "",
    batchSize: 500,
  },
  // S04 — pickup-receipt stall threshold default (twin of daemon getDefaultValue).
  queue: {
    pickupStallThresholdMinutes: 3,
    stuckSweepIntervalSeconds: 300,
    stuckSweepUnclaimedAgeMinutes: 60,
    stuckSweepMaxRowsPerPass: 200,
    wakeRetryIntervalSeconds: 300,
    wakeRetryCap: 3,
    wakeUnconfirmedWindowMinutes: 30,
    wakeSwapGraceSeconds: 180,
    wakeHumanRung: "always",
  },
} as const;

export const VALID_KEYS = [
  "daemon.port",
  "daemon.host",
  "daemon.db_conflict",
  // #2687: the seat pollers' cadence; startup-only (read once when the daemon starts). Twin of the daemon key.
  "daemon.seat_poll_interval_ms",
  // #3146: the seat identity reconciler's cadence; startup-only (read once when the daemon starts). Twin of the daemon key.
  "daemon.identity_poll_interval_ms",
  // #3637: how long a start waits for its child's readiness (rig daemon start, rig start, rig up, the TUI); read by
  // each start, not by the running daemon. Twin of the daemon key.
  "daemon.start_readiness_wait_seconds",
  QUEUE_WAIT_MAX_SECONDS_KEY,
  // The browser boundary's two allowlists, saved: the extra target names the daemon answers to and the extra browser origins it
  // accepts (a name your HTTPS entrance serves it under). Read once when the daemon starts; OPENRIG_ALLOWED_HOSTS /
  // OPENRIG_ALLOWED_ORIGINS win whenever they are set, even to "". Twins of the daemon keys.
  "daemon.allowed_hosts",
  "daemon.allowed_origins",
  // The slow-operation log's size before it rotates and how many rotated files it keeps (logs/slow-operations.jsonl, .1,
  // .2, ...). Read once when the daemon starts; defaults 1048576 bytes and 3 (at most 1000). Twins of the daemon keys.
  "daemon.slow_operations_max_bytes",
  "daemon.slow_operations_backups",
  // OPR.0.4.6.MH1 FR-1 — the persisted host-selection pointer (the
  // kubectl current-context shape). ONE static key, lockstep with the
  // daemon settings-store twin (parity test pins both). Registry-
  // membership validation of the VALUE happens at the `rig host select`
  // verb layer (the store stays value-agnostic); the daemon config
  // write is the one write path — the CLI verb is a thin client.
  // Default "local" (unset ≡ the local host — the FR-2 zero-regression
  // posture by construction).
  "host.selected",
  // OPR.0.4.6.MH1 FR-4 — the own-host display name (arch Ruling 1: home =
  // the settings twins, never hosts.yaml). One stored name, every surface
  // reads it (dashboard/explorer/ls/whoami). Write path = the daemon
  // config write via `rig host rename` (thin client, same as select).
  "host.name",
  // OPR.0.4.6.WF5 FR-2 — the host-level maturity-dial default (lockstep
  // with the daemon settings twin). "orchestrator" | "human_only";
  // unset ≡ orchestrator-first.
  "workflow.exception_routing",
  "db.path",
  "transcripts.enabled",
  "transcripts.path",
  // V1 pre-release CLI/daemon Item 1 — SC-29 EXCEPTION #4 allowlist
  // sub-piece: transcript rotation tunables (line count + poll interval).
  "transcripts.lines",
  "transcripts.poll_interval_seconds",
  "workspace.root",
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  // OPR.0.5.3.6 D1 — the topology tree root; lockstep with the daemon
  // settings-store twin. Derived default $OPENRIG_HOME/topology; the legacy
  // shared-docs/rigs location stays readable via the daemon's
  // resolveLegacyTopologyRigsRoot fallback (advisory-emitting).
  "topology.root",
  // OPR.0.5.9.5 Wave B — canonical context library; old key is refused.
  "context.root",
  "context.system_world",
  "specs.builtins_visible",
  "skills.root",
  // OPR.0.7.0.13 (router): the person's recorded yes to OpenRig's one-line seat-skills bootstrap in AGENTS.md / CLAUDE.md.
  "skills.router_line.enabled",
  "skills.core_leave_out",
  "onboarding.default_pack.enabled",
  "launch.non_interruptive",
  "launch.codex_login_shell",
  "launch.claude_sideload",
  "health.context_pressure.warning_percent",
  "health.context_pressure.critical_percent",
  "files.allowlist",
  // The daemon's Studio Files socket (read at daemon start). Lockstep with the daemon twin.
  "files.studio_socket",
  "progress.scan_roots",
  "ui.preview.refresh_interval_seconds",
  "ui.preview.max_pins",
  "ui.preview.default_lines",
  "ui.timezone",
  "ui.enabled",
  // Studio's daily Press reminders; false stops the ones Studio registered. Read at every Studio start.
  "press.enabled",
  // The managed Studio's environment file: a door (a server hooks module) in front of it and its settings, read and checked at every
  // Studio start; one that fails a check keeps Studio off with the reason. Default unset: the local owner's Studio.
  "studio.environment_file",
  "ui.topology_remote_seats",
  // The legacy web client's cap on simultaneously-live terminals. The daemon store
  // resolves it (SETTINGS_VALID_KEYS), so `rig config` must accept it too.
  "ui.terminal.max_live_terminals",
  "recovery.auto_drive_provider_prompts",
  "recovery.provider_auth_env_allowlist",
  // V1 Phase 4 SC-29 exception — allowlist-only additions.
  "agents.advisor_session",
  "agents.operator_session",
  // Explicit operator override (OPENRIG_* only; no legacy alias).
  "workspace.operator_seat_name",
  // V1 Phase 5 P5-3 SC-29 exception — allowlist-only additions.
  "feed.subscriptions.action_required",
  "feed.subscriptions.approvals",
  "feed.subscriptions.shipped",
  "feed.subscriptions.progress",
  "feed.subscriptions.audit_log",
  // plugin-primitive Phase 3a slice 3.5 — Codex feature flag.
  "runtime.codex.hooks_enabled",
  // Opt-in Codex PermissionRequest pre-review window; off by default (0..120 whole seconds).
  "runtime.codex.prereview_window_seconds",
  "runtime.readiness_timeout_seconds",
  // Slice 27 — Claude auto-compaction policy. SC-29 EXCEPTION #10:
  // 8 ConfigStore keys (lockstep with daemon SETTINGS_VALID_KEYS).
  "policies.claude_compaction.preparation_root",
  "policies.claude_compaction.enabled",
  "policies.claude_compaction.threshold_percent",
  "policies.claude_compaction.pre_compact_instruction",
  "policies.claude_compaction.compact_instruction",
  "policies.claude_compaction.message_inline",
  "policies.claude_compaction.message_file_path",
  "policies.claude_compaction.post_restore_audit_instruction",
  "policies.claude_compaction.post_restore_audit_mode",
  "policies.claude_compaction.live_conversation_max_delay_minutes",
  "policies.idle_gate_qitem.scan_interval_seconds",
  "policies.idle_gate_qitem.active_wake_interval_seconds",
  // B6 founder ruling — idle-gate auto-registration is NOT default-on; twin of
  // the daemon settings-store keys (see there for semantics).
  "policies.idle_gate_qitem.auto_register",
  "policies.idle_gate_qitem.opt_in_sessions",
  "policies.seat_scale.enabled",
  "policies.seat_scale.observe",
  "policies.seat_scale.idle_threshold_minutes",
  "policies.seat_scale.max_reaps_per_24h",
  "policies.seat_scale.on_demand_quiet_seconds",
  "policies.seat_scale.protected_rigs",
  "policies.seat_scale.opt_in_rigs",
  "snapshots.periodic.enabled",
  "snapshots.periodic.interval_seconds",
  "snapshots.periodic.retention_keep",
  // OPR.0.4.6.02 S1 — inner-tmux status-bar launch default. ONE static
  // boolean (default off), lockstep with the daemon settings-store twin
  // (the parity test pins both). Flip is future-launches-only (BR-1).
  "terminal.status_bar",
  "terminal.tmux_server",
  // The managed ~/.tmux.conf block's history-limit, written by `rig setup`; lockstep with the daemon twin.
  "terminal.history_limit",
  "terminal.fixed_geometry",
  "terminal.inherit_tmux_environment",
  // macOS window launcher app choice; CLI-read, twin of the daemon key (#5642).
  "terminal.macos_app",
  // Slice 15 — compact command-output defaults; lockstep with the daemon twin.
  "output.compact",
  "output.whoami_peers",
  "output.rebuild_recaps",
  // Slice 01 — Codex and Claude usage windows in the provider view; lockstep with the daemon twin.
  "provider.usage_windows",
  // The providers chosen at rig setup --providers, which kernel boot honours; lockstep with the daemon twin.
  "provider.selected",
  // Service-backed archives, including packing, preview and durable-target admission; default off.
  "bundle.services_enabled",
  "usage.pi_cost_facts",
  "usage.pi_openrouter_charge",
  "transport.verify_input_box",
  "transport.local_user_guard",
  "transport.retry_enabled",
  "transport.retry_base_ms",
  "transport.retry_cap_ms",
  "transport.retry_attempts",
  "transport.draft_delivery",
  // Slice 22 — typed decisions (OpenRouter + Jev), off by default; lockstep with the daemon twin.
  "decisions.enabled",
  "decisions.consumers",
  "decisions.template_dir",
  // rig acp serve's receiver when --to isn't given; lockstep with the daemon twin.
  "acp.to",
  // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs; CLI-settable twin,
  // lockstep with the daemon settings-store SETTINGS_VALID_KEYS.
  "retention.enabled",
  "retention.recaps_keep",
  "retention.transitions_days",
  "retention.watchdog_days",
  // How long the daemon keeps usage samples; lockstep with the daemon twin.
  "retention.usage_samples_days",
  "retention.watchdog_keep_per_job",
  // Slice 22 outcome 9 — stream retention: unreferenced items older than N days or beyond the newest N.
  "retention.stream_days",
  "retention.stream_max_items",
  "retention.exec_run_events_days",
  // The history-only event types of `events` older than N days, 0 (default) keeps them; lockstep with the daemon twin.
  "retention.events_days",
  // Closed queue work: content erased N days after it closed, then the row (only its id kept); 0 (default) keeps them;
  // lockstep with the daemon twin.
  "retention.closed_content_days",
  "retention.closed_metadata_days",
  // A completed send-log message's text goes N days after it was sent; 90 (default), 0 keeps it; lockstep with the daemon twin.
  "retention.send_log_text_days",
  // Queue erasure's ledger file (JSON lines of erased ids and actions); empty keeps none; lockstep with the daemon twin.
  "retention.erasure_ledger",
  "stream.intake",
  "retention.batch_size",
  // S04 — pickup-receipt stall threshold; lockstep with the daemon settings-store twin.
  "queue.pickup_stall_threshold_minutes",
  // S02 — standing-stuck-sweep cadence + unclaimed-obligation age; same lockstep.
  "queue.stuck_sweep_interval_seconds",
  "queue.stuck_sweep_unclaimed_age_minutes",
  "queue.stuck_sweep_max_rows_per_pass",
  // S01 — wake-or-escalate ladder: retry cadence + cap, F1 window, F2 swap grace.
  "queue.wake_retry_interval_seconds",
  "queue.wake_retry_cap",
  "queue.wake_unconfirmed_window_minutes",
  "queue.wake_swap_grace_seconds",
  // #811 — whether the operator rung posts agent-to-agent escalations to a person.
  // Under explicit-only, an ask that needs a person must be addressed to the person;
  // without a human registry, explicit-only posts everything, as always does.
  "queue.wake_human_rung",
] as const;

export type ValidKey = typeof VALID_KEYS[number];

export const ENV_MAP: Record<ValidKey, { primary: string; legacy?: string }> = {
  // Only the original runtime keys keep RIGGED_* aliases for upgrade
  // compatibility. New typed keys use OPENRIG_* only.
  "daemon.port": { primary: "OPENRIG_PORT", legacy: "RIGGED_PORT" },
  // OPR.0.4.6.MH1 FR-1/FR-4 — new keys, OPENRIG_* only (no RIGGED_* legacy).
  "host.selected": { primary: "OPENRIG_HOST_SELECTED" },
  "host.name": { primary: "OPENRIG_HOST_NAME" },
  // OPR.0.4.6.WF5 FR-2 — new key, OPENRIG_* only.
  "workflow.exception_routing": { primary: "OPENRIG_WORKFLOW_EXCEPTION_ROUTING" },
  "daemon.host": { primary: "OPENRIG_HOST", legacy: "RIGGED_HOST" },
  "daemon.db_conflict": { primary: "OPENRIG_DAEMON_DB_CONFLICT" },
  "daemon.seat_poll_interval_ms": { primary: "OPENRIG_SEAT_POLL_INTERVAL_MS" },
  "daemon.identity_poll_interval_ms": { primary: "OPENRIG_IDENTITY_POLL_INTERVAL_MS" },
  "daemon.start_readiness_wait_seconds": { primary: "OPENRIG_DAEMON_START_READINESS_WAIT_SECONDS" },
  [QUEUE_WAIT_MAX_SECONDS_KEY]: { primary: "OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS" },
  "daemon.allowed_hosts": { primary: "OPENRIG_ALLOWED_HOSTS" },
  "daemon.allowed_origins": { primary: "OPENRIG_ALLOWED_ORIGINS" },
  "daemon.slow_operations_max_bytes": { primary: "OPENRIG_SLOW_OPERATIONS_MAX_BYTES" },
  "daemon.slow_operations_backups": { primary: "OPENRIG_SLOW_OPERATIONS_BACKUPS" },
  "db.path": { primary: "OPENRIG_DB", legacy: "RIGGED_DB" },
  "transcripts.enabled": { primary: "OPENRIG_TRANSCRIPTS_ENABLED", legacy: "RIGGED_TRANSCRIPTS_ENABLED" },
  "transcripts.path": { primary: "OPENRIG_TRANSCRIPTS_PATH", legacy: "RIGGED_TRANSCRIPTS_PATH" },
  "transcripts.lines": { primary: "OPENRIG_TRANSCRIPTS_LINES" },
  "transcripts.poll_interval_seconds": { primary: "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS" },
  "workspace.root": { primary: "OPENRIG_WORKSPACE_ROOT" },
  "workspace.slices_root": { primary: "OPENRIG_WORKSPACE_SLICES_ROOT" },
  "workspace.steering_path": { primary: "OPENRIG_WORKSPACE_STEERING_PATH" },
  "workspace.specs_root": { primary: "OPENRIG_WORKSPACE_SPECS_ROOT" },
  "workspace.projects_root": { primary: "OPENRIG_WORKSPACE_PROJECTS_ROOT" },
  "workspace.catalog_path": { primary: "OPENRIG_WORKSPACE_CATALOG_PATH" },
  "topology.root": { primary: "OPENRIG_TOPOLOGY_ROOT" },
  "context.root": { primary: "OPENRIG_CONTEXT_ROOT" },
  "context.system_world": { primary: "OPENRIG_CONTEXT_SYSTEM_WORLD" },
  "specs.builtins_visible": { primary: "OPENRIG_SPECS_BUILTINS_VISIBLE" },
  "skills.root": { primary: "OPENRIG_SKILLS_ROOT" },
  "skills.router_line.enabled": { primary: "OPENRIG_SKILLS_ROUTER_LINE_ENABLED" },
  "skills.core_leave_out": { primary: "OPENRIG_SKILLS_CORE_LEAVE_OUT" },
  "onboarding.default_pack.enabled": { primary: "OPENRIG_ONBOARDING_DEFAULT_PACK_ENABLED" },
  "launch.non_interruptive": { primary: "OPENRIG_LAUNCH_NON_INTERRUPTIVE" },
  "launch.codex_login_shell": { primary: "OPENRIG_LAUNCH_CODEX_LOGIN_SHELL" },
  "launch.claude_sideload": { primary: "OPENRIG_LAUNCH_CLAUDE_SIDELOAD" },
  "health.context_pressure.warning_percent": { primary: "OPENRIG_HEALTH_CONTEXT_PRESSURE_WARNING_PERCENT" },
  "health.context_pressure.critical_percent": { primary: "OPENRIG_HEALTH_CONTEXT_PRESSURE_CRITICAL_PERCENT" },
  // UEP env-var graduation: existing OPENRIG_FILES_ALLOWLIST /
  // OPENRIG_PROGRESS_SCAN_ROOTS become the env override for the new
  // typed keys (no breaking change).
  "files.allowlist": { primary: "OPENRIG_FILES_ALLOWLIST" },
  "files.studio_socket": { primary: "OPENRIG_FILES_STUDIO_SOCKET" },
  "progress.scan_roots": { primary: "OPENRIG_PROGRESS_SCAN_ROOTS" },
  "ui.preview.refresh_interval_seconds": { primary: "OPENRIG_UI_PREVIEW_REFRESH_INTERVAL_SECONDS" },
  "ui.preview.max_pins": { primary: "OPENRIG_UI_PREVIEW_MAX_PINS" },
  "ui.timezone": { primary: "OPENRIG_UI_TIMEZONE" },
  "ui.enabled": { primary: "OPENRIG_UI_ENABLED" },
  "press.enabled": { primary: "OPENRIG_PRESS_ENABLED" },
  "studio.environment_file": { primary: "OPENRIG_STUDIO_ENVIRONMENT_FILE" },
  "ui.topology_remote_seats": { primary: "OPENRIG_UI_TOPOLOGY_REMOTE_SEATS" },
  "ui.terminal.max_live_terminals": { primary: "OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS" },
  "ui.preview.default_lines": { primary: "OPENRIG_UI_PREVIEW_DEFAULT_LINES" },
  "recovery.auto_drive_provider_prompts": { primary: "OPENRIG_RECOVERY_AUTO_DRIVE_PROVIDER_PROMPTS" },
  "recovery.provider_auth_env_allowlist": { primary: "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST" },
  "agents.advisor_session": { primary: "OPENRIG_AGENTS_ADVISOR_SESSION" },
  "agents.operator_session": { primary: "OPENRIG_AGENTS_OPERATOR_SESSION" },
  "workspace.operator_seat_name": { primary: "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME" },
  "feed.subscriptions.action_required": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_ACTION_REQUIRED" },
  "feed.subscriptions.approvals": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_APPROVALS" },
  "feed.subscriptions.shipped": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_SHIPPED" },
  "feed.subscriptions.progress": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_PROGRESS" },
  "feed.subscriptions.audit_log": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_AUDIT_LOG" },
  // Net-new key post-rename: OPENRIG_X primary only per the 5-key
  // boundary doctrine (no RIGGED_X legacy on net-new keys).
  "runtime.codex.hooks_enabled": { primary: "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED" },
  "runtime.codex.prereview_window_seconds": { primary: "OPENRIG_RUNTIME_CODEX_PREREVIEW_WINDOW_SECONDS" },
  "runtime.readiness_timeout_seconds": { primary: "OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS" },
  // Slice 27 — Claude auto-compaction policy. OPENRIG_X primary only
  // (net-new keys, no legacy).
  "policies.claude_compaction.preparation_root": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_PREPARATION_ROOT" },
  "policies.claude_compaction.enabled": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED" },
  "policies.claude_compaction.threshold_percent": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT" },
  "policies.claude_compaction.pre_compact_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION" },
  "policies.claude_compaction.compact_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_COMPACT_INSTRUCTION" },
  "policies.claude_compaction.message_inline": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_INLINE" },
  "policies.claude_compaction.message_file_path": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_FILE_PATH" },
  "policies.claude_compaction.post_restore_audit_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION" },
  "policies.claude_compaction.post_restore_audit_mode": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_MODE" },
  "policies.claude_compaction.live_conversation_max_delay_minutes": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_LIVE_CONVERSATION_MAX_DELAY_MINUTES" },
  "policies.idle_gate_qitem.scan_interval_seconds": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_SCAN_INTERVAL_SECONDS" },
  "policies.idle_gate_qitem.active_wake_interval_seconds": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_ACTIVE_WAKE_INTERVAL_SECONDS" },
  "policies.idle_gate_qitem.auto_register": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_AUTO_REGISTER" },
  "policies.idle_gate_qitem.opt_in_sessions": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS" },
  "policies.seat_scale.enabled": { primary: "OPENRIG_POLICIES_SEAT_SCALE_ENABLED" },
  "policies.seat_scale.observe": { primary: "OPENRIG_POLICIES_SEAT_SCALE_OBSERVE" },
  "policies.seat_scale.idle_threshold_minutes": { primary: "OPENRIG_POLICIES_SEAT_SCALE_IDLE_THRESHOLD_MINUTES" },
  "policies.seat_scale.max_reaps_per_24h": { primary: "OPENRIG_POLICIES_SEAT_SCALE_MAX_REAPS_PER_24H" },
  "policies.seat_scale.on_demand_quiet_seconds": { primary: "OPENRIG_POLICIES_SEAT_SCALE_ON_DEMAND_QUIET_SECONDS" },
  "policies.seat_scale.protected_rigs": { primary: "OPENRIG_POLICIES_SEAT_SCALE_PROTECTED_RIGS" },
  "policies.seat_scale.opt_in_rigs": { primary: "OPENRIG_POLICIES_SEAT_SCALE_OPT_IN_RIGS" },
  "snapshots.periodic.enabled": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_ENABLED" },
  "snapshots.periodic.interval_seconds": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_INTERVAL_SECONDS" },
  "snapshots.periodic.retention_keep": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_RETENTION_KEEP" },
  // OPR.0.4.6.02 S1 — net-new key; OPENRIG_* primary only (no RIGGED_* legacy).
  "terminal.status_bar": { primary: "OPENRIG_TERMINAL_STATUS_BAR" },
  "terminal.tmux_server": { primary: "OPENRIG_TMUX_SERVER" },
  "terminal.history_limit": { primary: "OPENRIG_TERMINAL_HISTORY_LIMIT" },
  "terminal.fixed_geometry": { primary: "OPENRIG_TERMINAL_FIXED_GEOMETRY" },
  "terminal.inherit_tmux_environment": { primary: "OPENRIG_TERMINAL_INHERIT_TMUX_ENVIRONMENT" },
  "terminal.macos_app": { primary: "OPENRIG_TERMINAL_MACOS_APP" },
  "output.compact": { primary: "OPENRIG_OUTPUT_COMPACT" },
  "output.whoami_peers": { primary: "OPENRIG_OUTPUT_WHOAMI_PEERS" },
  "output.rebuild_recaps": { primary: "OPENRIG_OUTPUT_REBUILD_RECAPS" },
  "provider.usage_windows": { primary: "OPENRIG_PROVIDER_USAGE_WINDOWS" },
  "provider.selected": { primary: "OPENRIG_PROVIDER_SELECTED" },
  "bundle.services_enabled": { primary: "OPENRIG_BUNDLE_SERVICES_ENABLED" },
  "usage.pi_cost_facts": { primary: "OPENRIG_USAGE_PI_COST_FACTS" },
  "usage.pi_openrouter_charge": { primary: "OPENRIG_USAGE_PI_OPENROUTER_CHARGE" },
  "transport.local_user_guard": { primary: "OPENRIG_TRANSPORT_LOCAL_USER_GUARD" },
  "transport.retry_enabled": { primary: "OPENRIG_TRANSPORT_RETRY_ENABLED" },
  "transport.retry_base_ms": { primary: "OPENRIG_TRANSPORT_RETRY_BASE_MS" },
  "transport.retry_cap_ms": { primary: "OPENRIG_TRANSPORT_RETRY_CAP_MS" },
  "transport.retry_attempts": { primary: "OPENRIG_TRANSPORT_RETRY_ATTEMPTS" },
  "transport.verify_input_box": { primary: "OPENRIG_TRANSPORT_VERIFY_INPUT_BOX" },
  "transport.draft_delivery": { primary: "OPENRIG_TRANSPORT_DRAFT_DELIVERY" },
  "decisions.enabled": { primary: "OPENRIG_DECISIONS_ENABLED" },
  "decisions.consumers": { primary: "OPENRIG_DECISIONS_CONSUMERS" },
  "decisions.template_dir": { primary: "OPENRIG_DECISIONS_TEMPLATE_DIR" },
  "acp.to": { primary: "OPENRIG_ACP_TO" },
  // OPR.0.4.6.FS-1 W2 — retention knobs; net-new keys, OPENRIG_* primary only.
  "retention.enabled": { primary: "OPENRIG_RETENTION_ENABLED" },
  "retention.recaps_keep": { primary: "OPENRIG_RETENTION_RECAPS_KEEP" },
  "retention.transitions_days": { primary: "OPENRIG_RETENTION_TRANSITIONS_DAYS" },
  "retention.watchdog_days": { primary: "OPENRIG_RETENTION_WATCHDOG_DAYS" },
  "retention.usage_samples_days": { primary: "OPENRIG_RETENTION_USAGE_SAMPLES_DAYS" },
  "retention.watchdog_keep_per_job": { primary: "OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB" },
  "retention.stream_days": { primary: "OPENRIG_RETENTION_STREAM_DAYS" },
  "retention.stream_max_items": { primary: "OPENRIG_RETENTION_STREAM_MAX_ITEMS" },
  "retention.exec_run_events_days": { primary: "OPENRIG_RETENTION_EXEC_RUN_EVENTS_DAYS" },
  "retention.events_days": { primary: "OPENRIG_RETENTION_EVENTS_DAYS" },
  "retention.closed_content_days": { primary: "OPENRIG_RETENTION_CLOSED_CONTENT_DAYS" },
  "retention.closed_metadata_days": { primary: "OPENRIG_RETENTION_CLOSED_METADATA_DAYS" },
  "retention.send_log_text_days": { primary: "OPENRIG_RETENTION_SEND_LOG_TEXT_DAYS" },
  "retention.erasure_ledger": { primary: "OPENRIG_RETENTION_ERASURE_LEDGER" },
  "stream.intake": { primary: "OPENRIG_STREAM_INTAKE" },
  "retention.batch_size": { primary: "OPENRIG_RETENTION_BATCH_SIZE" },
  "queue.pickup_stall_threshold_minutes": { primary: "OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES" },
  "queue.stuck_sweep_interval_seconds": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS" },
  "queue.stuck_sweep_unclaimed_age_minutes": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES" },
  "queue.stuck_sweep_max_rows_per_pass": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_MAX_ROWS_PER_PASS" },
  "queue.wake_retry_interval_seconds": { primary: "OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS" },
  "queue.wake_retry_cap": { primary: "OPENRIG_QUEUE_WAKE_RETRY_CAP" },
  "queue.wake_unconfirmed_window_minutes": { primary: "OPENRIG_QUEUE_WAKE_UNCONFIRMED_WINDOW_MINUTES" },
  "queue.wake_swap_grace_seconds": { primary: "OPENRIG_QUEUE_WAKE_SWAP_GRACE_SECONDS" },
  "queue.wake_human_rung": { primary: "OPENRIG_QUEUE_WAKE_HUMAN_RUNG" },
};

// Maps dotted-string config keys to the camelCase RiggedConfig path.
// Workspace per-subdir keys are stored on disk as `workspace.slices_root`
// (snake) and exposed in RiggedConfig as `workspace.slicesRoot` (camel)
// to match TS conventions.
const KEY_TO_PATH: Record<ValidKey, string[]> = {
  "daemon.port": ["daemon", "port"],
  "host.selected": ["host", "selected"],
  "host.name": ["host", "name"],
  "workflow.exception_routing": ["workflow", "exceptionRouting"],
  "daemon.host": ["daemon", "host"],
  "daemon.db_conflict": ["daemon", "dbConflict"],
  "daemon.seat_poll_interval_ms": ["daemon", "seatPollIntervalMs"],
  "daemon.identity_poll_interval_ms": ["daemon", "identityPollIntervalMs"],
  "daemon.start_readiness_wait_seconds": ["daemon", "startReadinessWaitSeconds"],
  [QUEUE_WAIT_MAX_SECONDS_KEY]: ["daemon", "queueWaitMaxSeconds"],
  "daemon.allowed_hosts": ["daemon", "allowedHosts"],
  "daemon.allowed_origins": ["daemon", "allowedOrigins"],
  "daemon.slow_operations_max_bytes": ["daemon", "slowOperationsMaxBytes"],
  "daemon.slow_operations_backups": ["daemon", "slowOperationsBackups"],
  "db.path": ["db", "path"],
  "transcripts.enabled": ["transcripts", "enabled"],
  "transcripts.path": ["transcripts", "path"],
  "transcripts.lines": ["transcripts", "lines"],
  "transcripts.poll_interval_seconds": ["transcripts", "pollIntervalSeconds"],
  "workspace.root": ["workspace", "root"],
  "workspace.slices_root": ["workspace", "slicesRoot"],
  "workspace.steering_path": ["workspace", "steeringPath"],
  "workspace.specs_root": ["workspace", "specsRoot"],
  "workspace.projects_root": ["workspace", "projectsRoot"],
  "workspace.catalog_path": ["workspace", "catalogPath"],
  "topology.root": ["topology", "root"],
  "context.root": ["context", "root"],
  "context.system_world": ["context", "systemWorld"],
  "specs.builtins_visible": ["specs", "builtinsVisible"],
  "skills.root": ["skills", "root"],
  "skills.router_line.enabled": ["skills", "routerLine", "enabled"],
  "skills.core_leave_out": ["skills", "coreLeaveOut"],
  "onboarding.default_pack.enabled": ["onboarding", "defaultPack", "enabled"],
  "launch.non_interruptive": ["launch", "nonInterruptive"],
  "launch.codex_login_shell": ["launch", "codexLoginShell"],
  "launch.claude_sideload": ["launch", "claudeSideload"],
  "health.context_pressure.warning_percent": ["health", "contextPressure", "warningPercent"],
  "health.context_pressure.critical_percent": ["health", "contextPressure", "criticalPercent"],
  "files.allowlist": ["files", "allowlist"],
  "files.studio_socket": ["files", "studioSocket"],
  "progress.scan_roots": ["progress", "scanRoots"],
  "ui.preview.refresh_interval_seconds": ["ui", "preview", "refreshIntervalSeconds"],
  "ui.preview.max_pins": ["ui", "preview", "maxPins"],
  "ui.timezone": ["ui", "timezone"],
  "ui.enabled": ["ui", "enabled"],
  "press.enabled": ["press", "enabled"],
  "studio.environment_file": ["studio", "environmentFile"],
  "ui.topology_remote_seats": ["ui", "topologyRemoteSeats"],
  "ui.terminal.max_live_terminals": ["ui", "terminal", "maxLiveTerminals"],
  "ui.preview.default_lines": ["ui", "preview", "defaultLines"],
  "recovery.auto_drive_provider_prompts": ["recovery", "autoDriveProviderPrompts"],
  "recovery.provider_auth_env_allowlist": ["recovery", "providerAuthEnvAllowlist"],
  "agents.advisor_session": ["agents", "advisorSession"],
  "agents.operator_session": ["agents", "operatorSession"],
  "workspace.operator_seat_name": ["workspace", "operatorSeatName"],
  "feed.subscriptions.action_required": ["feed", "subscriptions", "actionRequired"],
  "feed.subscriptions.approvals": ["feed", "subscriptions", "approvals"],
  "feed.subscriptions.shipped": ["feed", "subscriptions", "shipped"],
  "feed.subscriptions.progress": ["feed", "subscriptions", "progress"],
  "feed.subscriptions.audit_log": ["feed", "subscriptions", "auditLog"],
  "runtime.codex.hooks_enabled": ["runtime", "codex", "hooksEnabled"],
  "runtime.codex.prereview_window_seconds": ["runtime", "codex", "prereviewWindowSeconds"],
  "runtime.readiness_timeout_seconds": ["runtime", "readinessTimeoutSeconds"],
  "policies.claude_compaction.preparation_root": ["policies", "claudeCompaction", "preparationRoot"],
  "policies.claude_compaction.enabled": ["policies", "claudeCompaction", "enabled"],
  "policies.claude_compaction.threshold_percent": ["policies", "claudeCompaction", "thresholdPercent"],
  "policies.claude_compaction.pre_compact_instruction": ["policies", "claudeCompaction", "preCompactInstruction"],
  "policies.claude_compaction.compact_instruction": ["policies", "claudeCompaction", "compactInstruction"],
  "policies.claude_compaction.message_inline": ["policies", "claudeCompaction", "messageInline"],
  "policies.claude_compaction.message_file_path": ["policies", "claudeCompaction", "messageFilePath"],
  "policies.claude_compaction.post_restore_audit_instruction": ["policies", "claudeCompaction", "postRestoreAuditInstruction"],
  "policies.claude_compaction.post_restore_audit_mode": ["policies", "claudeCompaction", "postRestoreAuditMode"],
  "policies.claude_compaction.live_conversation_max_delay_minutes": ["policies", "claudeCompaction", "liveConversationMaxDelayMinutes"],
  "policies.idle_gate_qitem.scan_interval_seconds": ["policies", "idleGateQitem", "scanIntervalSeconds"],
  "policies.idle_gate_qitem.active_wake_interval_seconds": ["policies", "idleGateQitem", "activeWakeIntervalSeconds"],
  "policies.idle_gate_qitem.auto_register": ["policies", "idleGateQitem", "autoRegister"],
  "policies.idle_gate_qitem.opt_in_sessions": ["policies", "idleGateQitem", "optInSessions"],
  "policies.seat_scale.enabled": ["policies", "seatScale", "enabled"],
  "policies.seat_scale.observe": ["policies", "seatScale", "observe"],
  "policies.seat_scale.idle_threshold_minutes": ["policies", "seatScale", "idleThresholdMinutes"],
  "policies.seat_scale.max_reaps_per_24h": ["policies", "seatScale", "maxReapsPer24h"],
  "policies.seat_scale.on_demand_quiet_seconds": ["policies", "seatScale", "onDemandQuietSeconds"],
  "policies.seat_scale.protected_rigs": ["policies", "seatScale", "protectedRigs"],
  "policies.seat_scale.opt_in_rigs": ["policies", "seatScale", "optInRigs"],
  "snapshots.periodic.enabled": ["snapshots", "periodic", "enabled"],
  "snapshots.periodic.interval_seconds": ["snapshots", "periodic", "intervalSeconds"],
  "snapshots.periodic.retention_keep": ["snapshots", "periodic", "retentionKeep"],
  "terminal.status_bar": ["terminal", "statusBar"],
  "terminal.tmux_server": ["terminal", "tmuxServer"],
  "terminal.history_limit": ["terminal", "historyLimit"],
  "terminal.fixed_geometry": ["terminal", "fixedGeometry"],
  "terminal.inherit_tmux_environment": ["terminal", "inheritTmuxEnvironment"],
  "terminal.macos_app": ["terminal", "macosApp"],
  "output.compact": ["output", "compact"],
  "output.whoami_peers": ["output", "whoamiPeers"],
  "output.rebuild_recaps": ["output", "rebuildRecaps"],
  "provider.usage_windows": ["provider", "usageWindows"],
  "provider.selected": ["provider", "selected"],
  "bundle.services_enabled": ["bundle", "servicesEnabled"],
  "usage.pi_cost_facts": ["usage", "piCostFacts"],
  "usage.pi_openrouter_charge": ["usage", "piOpenRouterCharge"],
  "transport.local_user_guard": ["transport", "localUserGuard"],
  "transport.retry_enabled": ["transport", "retryEnabled"],
  "transport.retry_base_ms": ["transport", "retryBaseMs"],
  "transport.retry_cap_ms": ["transport", "retryCapMs"],
  "transport.retry_attempts": ["transport", "retryAttempts"],
  "transport.verify_input_box": ["transport", "verifyInputBox"],
  "transport.draft_delivery": ["transport", "draftDelivery"],
  "decisions.enabled": ["decisions", "enabled"],
  "decisions.consumers": ["decisions", "consumers"],
  "decisions.template_dir": ["decisions", "templateDir"],
  "acp.to": ["acp", "to"],
  "retention.enabled": ["retention", "enabled"],
  "retention.recaps_keep": ["retention", "recapsKeep"],
  "retention.transitions_days": ["retention", "transitionsDays"],
  "retention.watchdog_days": ["retention", "watchdogDays"],
  "retention.usage_samples_days": ["retention", "usageSamplesDays"],
  "retention.watchdog_keep_per_job": ["retention", "watchdogKeepPerJob"],
  "retention.stream_days": ["retention", "streamDays"],
  "retention.stream_max_items": ["retention", "streamMaxItems"],
  "retention.exec_run_events_days": ["retention", "execRunEventsDays"],
  "retention.events_days": ["retention", "eventsDays"],
  "retention.closed_content_days": ["retention", "closedContentDays"],
  "retention.closed_metadata_days": ["retention", "closedMetadataDays"],
  "retention.send_log_text_days": ["retention", "sendLogTextDays"],
  "retention.erasure_ledger": ["retention", "erasureLedger"],
  "stream.intake": ["stream", "intake"],
  "retention.batch_size": ["retention", "batchSize"],
  "queue.pickup_stall_threshold_minutes": ["queue", "pickupStallThresholdMinutes"],
  "queue.stuck_sweep_interval_seconds": ["queue", "stuckSweepIntervalSeconds"],
  "queue.stuck_sweep_unclaimed_age_minutes": ["queue", "stuckSweepUnclaimedAgeMinutes"],
  "queue.stuck_sweep_max_rows_per_pass": ["queue", "stuckSweepMaxRowsPerPass"],
  "queue.wake_retry_interval_seconds": ["queue", "wakeRetryIntervalSeconds"],
  "queue.wake_retry_cap": ["queue", "wakeRetryCap"],
  "queue.wake_unconfirmed_window_minutes": ["queue", "wakeUnconfirmedWindowMinutes"],
  "queue.wake_swap_grace_seconds": ["queue", "wakeSwapGraceSeconds"],
  "queue.wake_human_rung": ["queue", "wakeHumanRung"],
};

function isValidKey(key: string): key is ValidKey {
  return (VALID_KEYS as readonly string[]).includes(key);
}

const REMOVED_CONTEXT_KEY = "context.packs_root";
const REMOVED_CONTEXT_ENV = "OPENRIG_CONTEXT_PACKS_ROOT";

export function removedContextSettingMessage(key: string): string | null {
  return key === REMOVED_CONTEXT_KEY
    ? 'Config key "context.packs_root" was removed; use "context.root".'
    : null;
}

function assertNoRemovedContextSetting(fileConfig: Record<string, unknown>): void {
  if (process.env[REMOVED_CONTEXT_ENV]?.trim()) {
    throw new Error(
      "OPENRIG_CONTEXT_PACKS_ROOT was removed; use OPENRIG_CONTEXT_ROOT (config key context.root).",
    );
  }
  if (getNestedValue(fileConfig, ["context", "packsRoot"]) !== undefined) {
    throw new Error(
      'Config file contains removed key "context.packs_root" (context.packsRoot); replace it with "context.root" (context.root).',
    );
  }
}

// ── OPR.0.4.4.15 (G15-P1) — TWIN of the daemon settings-store's ONE
// registered dynamic key class: `feed.subscriptions.<hostId>.enabled`
// (boolean; v1 per-host key set CLOSED to {enabled}; no env mapping).
// Kept in lockstep with packages/daemon/src/domain/user-settings/
// settings-store.ts — the parity test pins both twins (host-registry twin
// discipline). Reserved segments cover key-level snake_case AND FILE-level
// camelCase toggle names so no host id shadows a flat toggle at either
// layer. The fixed prefix/suffix delimit a literal host id, including dots.
// Every other unknown key keeps the reject-loud behavior.
const FEED_HOST_KEY_RE = /^feed\.subscriptions\.([A-Za-z0-9_.-]+)\.enabled$/;
export const FEED_HOST_RESERVED_SEGMENTS = new Set([
  "action_required",
  "actionRequired",
  "approvals",
  "shipped",
  "progress",
  "audit_log",
  "auditLog",
  "enabled",
]);

export function parseFeedHostSubscriptionKey(key: string): { hostId: string } | null {
  const m = key.match(FEED_HOST_KEY_RE);
  if (!m) return null;
  const hostId = m[1]!;
  if (FEED_HOST_RESERVED_SEGMENTS.has(hostId)) return null;
  return { hostId };
}

function coerceFeedHostSubscriptionValue(key: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`Invalid value for ${key}: expected "true" or "false", got "${raw}"`);
}

function getNestedValue(obj: Record<string, unknown>, parts: string[]): unknown {
  let current: unknown = obj;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * After a reset deletes a leaf key, remove any now-empty object literals along
 * the leaf's own parent path, walking from the deepest parent toward the root.
 * Stops as soon as a parent still has a key (a sibling, or an unrelated key),
 * so unrelated empty objects elsewhere in the file are never touched. If the
 * walk empties the root itself, it is left as `{}` rather than removed.
 */
function pruneEmptyAncestors(root: Record<string, unknown>, parentParts: string[]): void {
  for (let depth = parentParts.length; depth >= 1; depth--) {
    const obj = getNestedValue(root, parentParts.slice(0, depth));
    if (obj == null || typeof obj !== "object" || Object.keys(obj).length > 0) break;
    const grandparent = depth === 1 ? root : (getNestedValue(root, parentParts.slice(0, depth - 1)) as Record<string, unknown>);
    delete grandparent[parentParts[depth - 1]!];
  }
}

function setNestedValue(obj: Record<string, unknown>, parts: string[], value: unknown): void {
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (!(part in current) || typeof current[part] !== "object" || current[part] === null) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]!] = value;
}

// Per-subdir defaults derived from workspace.root. Steering is a FILE path.
// Slice discovery defaults to the mission-aware workspace/missions contract;
// the indexer remains backward-compatible with flat slice roots when an
// operator sets workspace.slices_root explicitly.
// Files and Progress default to the whole workspace so a fresh
// `rig config init-workspace` install is browsable without extra env wiring.
export function deriveWorkspaceDefault(key: ValidKey, workspaceRoot: string): string {
  switch (key) {
    case "workspace.slices_root":      return join(workspaceRoot, "missions");
    case "workspace.steering_path":    return join(workspaceRoot, "STEERING.md");
    case "workspace.specs_root":       return join(workspaceRoot, "specs");
    case "workspace.projects_root":    return join(workspaceRoot, "projects");
    case "workspace.catalog_path":     return join(workspaceRoot, "workspace.yaml");
    case "files.allowlist":            return `workspace:${workspaceRoot}`;
    case "progress.scan_roots":        return `workspace:${workspaceRoot}`;
    // Same unset default as the daemon settings store.
    case "workspace.operator_seat_name": return ""; // unset: discover a registered human, never invent a kernel seat
    default: return "";
  }
}

function deriveLegacyWorkspaceDefault(key: ValidKey, workspaceRoot: string): string | null {
  switch (key) {
    case "workspace.slices_root": return join(workspaceRoot, "slices");
    case "workspace.steering_path": return join(workspaceRoot, "steering", "STEERING.md");
    default: return null;
  }
}

function matchesLegacyWorkspaceDefault(value: unknown, expected: string): boolean {
  if (value === expected) return true;
  if (process.platform !== "win32" || typeof value !== "string") return false;
  if (normalize(value) === normalize(expected)) return true;
  try { return realpathSync.native(value) === realpathSync.native(expected); }
  catch { return false; }
}

const WORKSPACE_DERIVED_KEYS: ReadonlySet<ValidKey> = new Set([
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  "files.allowlist",
  "progress.scan_roots",
  "workspace.operator_seat_name",
]);

function getDefaultValue(key: ValidKey, workspaceRoot: string): string | number | boolean {
  if (WORKSPACE_DERIVED_KEYS.has(key)) {
    return deriveWorkspaceDefault(key, workspaceRoot);
  }
  return getNestedValue(DEFAULTS as unknown as Record<string, unknown>, KEY_TO_PATH[key]) as string | number | boolean;
}

const ALLOWED_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/;
/**
 * The daemon's two allowlists (twin of the daemon store's): comma lists in the daemon's own format. Its parsers drop an entry they
 * can't use (a host with a port, an origin with a path), so a saved value names that entry instead. "" clears the list.
 * daemon.allowed_hosts: host names or IP addresses, no port. daemon.allowed_origins: http(s)://host[:port] with no path, a bare host
 * name (any scheme and port), or another scheme's exact origin. Returns the problem, or null.
 */
export function allowedListProblem(key: "daemon.allowed_hosts" | "daemon.allowed_origins", raw: string): string | null {
  for (const item of raw.split(",")) {
    const e = item.trim().toLowerCase();
    if (!e) continue;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f\s]/.test(e)) return `Invalid value for ${key}: "${item.trim()}" has a space or a control character`;
    const bare = (h: string) => ALLOWED_NAME.test(h) || isIP(h.replace(/^\[|\]$/g, "")) !== 0;
    if (key === "daemon.allowed_hosts") {
      if (!bare(e)) return `Invalid value for ${key}: "${item.trim()}" isn't a host name (give the name alone, with no port or scheme)`;
      continue;
    }
    if (/^https?:\/\//.test(e)) {
      let u: URL;
      try { u = new URL(e); } catch { return `Invalid value for ${key}: "${item.trim()}" isn't an origin`; }
      if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return `Invalid value for ${key}: "${item.trim()}" must be an origin alone (no path, query or user)`;
      if (!bare(u.hostname)) return `Invalid value for ${key}: "${item.trim()}" has no usable host name`;
    } else if (!e.includes("://") && !bare(e)) {
      return `Invalid value for ${key}: "${item.trim()}" isn't a host name or an origin`;
    }
  }
  return null;
}

/**
 * What a saved daemon.allowed_origins value holds that the browser boundary will ignore (twin of the daemon store's). The boundary
 * reads an http(s) entry as written (scheme://host[:port], an optional trailing slash), not as URL parsing repairs it, so an entry
 * such as "https:///me.ts.net" saves but never matches. Said at save, never refused or rewritten: it's a likely typo, not a
 * reason to stop the save, since the list's other entries still apply and OPENRIG_ALLOWED_ORIGINS can replace the setting.
 */
export function ignoredOriginEntries(raw: string): string[] {
  return raw.split(",").map((item) => item.trim())
    .filter((item) => /^https?:\/\//i.test(item) && !/^https?:\/\/[^/?#]+\/?$/i.test(item))
    .map((item) => `daemon.allowed_origins entry "${item}" is saved, but the browser origin check ignores it: write an origin as scheme://host[:port], e.g. https://me.ts.net`);
}

function coerceValue(key: ValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const defaultVal = getDefaultValue(key, workspaceRoot);
  if (typeof defaultVal === "number") {
    // This key caps rather than rejects an out-of-range whole number, so a person (or a seat
    // launched with a hand-set env var) who overshoots the window gets the longest/shortest
    // window instead of a failed write.
    if (key === "runtime.codex.prereview_window_seconds") {
      if (!/^-?\d+$/.test((raw ?? "").trim())) {
        throw new Error(`Invalid value for ${key}: must be a whole number of seconds, got "${raw}"`);
      }
      return Math.min(120, Math.max(0, parseInt(raw, 10)));
    }
    const n = parseInt(raw, 10);
    if (isNaN(n)) throw new Error(`Invalid value for ${key}: expected a number, got "${raw}"`);
    return n;
  }
  if (typeof defaultVal === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw new Error(`Invalid value for ${key}: expected true/false, got "${raw}"`);
  }
  return raw;
}

// Slice 27 — strict per-key constraint validators applied AFTER coerceValue
// in `set()`. The generic coerce uses parseInt which accepts partial
// parses (e.g., "80abc" → 80) and truncates fractions ("80.5" → 80); for
// keys with documented range/integer contracts this is unsafe. Per
// banked feedback_static_gates_mirror_runtime_validators, the runtime
// validator is the source of truth and must reject what the contract
// forbids.
function positiveIntegerConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced <= 0) {
      throw new Error(`Invalid value for ${key}: must be a positive integer, got "${raw}"`);
    }
  };
}

/** A whole number from 1 to max (Number.MAX_SAFE_INTEGER unless given); the message names the unit, range and default, so a refused set says what to write. */
function positiveSafeIntegerConstraint(key: string, unit: string, defaultValue: number, max = Number.MAX_SAFE_INTEGER) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isSafeInteger(coerced) || coerced < 1 || coerced > max) {
      throw new Error(`Invalid value for ${key}: must be a whole number of ${unit} from 1 to ${max} (default ${defaultValue}), got "${raw}"`);
    }
  };
}

function nonNegativeIntegerConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for ${key}: must be a non-negative integer, got "${raw}"`);
    }
  };
}

function wakeHumanRungConstraint(raw: string): void {
  if (raw !== "always" && raw !== "explicit-only") {
    throw new Error(`Invalid value for queue.wake_human_rung: must be "always" or "explicit-only", got "${raw}"`);
  }
}

function percentageConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test((raw ?? "").trim())
      || typeof coerced !== "number"
      || !Number.isInteger(coerced)
      || coerced < 1
      || coerced > 100) {
      throw new Error(`Invalid value for ${key}: must be an integer in [1, 100], got "${raw}"`);
    }
  };
}

function retryInteger(max: number) {
  return (raw: string, value: string | number | boolean) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new Error(`Expected an integer between 1 and ${max}.`);
    }
  };
}

const KEY_CONSTRAINTS: Partial<Record<ValidKey, (raw: string, coerced: string | number | boolean) => void>> = {
  "studio.environment_file": (raw) => {
    // The managed Studio's environment file (its door and settings). An absolute path, or "" for none (the ordinary local Studio).
    if (raw.trim() && !isAbsolute(raw.trim())) throw new Error(`Invalid value for studio.environment_file: an absolute path, or "" for none, got "${raw}"`);
  },
  "skills.core_leave_out": (raw) => {
    // Skill folder names, because the daemon moves those folders out of its vendored openrig-core copy.
    const bad = raw.split(",").map((id) => id.trim()).filter((id) => id && !/^[a-z0-9][a-z0-9-]*$/.test(id));
    if (bad.length) throw new Error(`Invalid value for skills.core_leave_out: comma-separated openrig-core skill names (e.g. digests), or "" for none; not a skill name: ${bad.join(", ")}`);
  },
  "retention.recaps_keep": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid value for retention.recaps_keep: must be an integer >= 0, got "${raw}"`);
    }
  },
  "transport.retry_base_ms": retryInteger(120_000),
  "transport.retry_cap_ms": retryInteger(120_000),
  "transport.retry_attempts": retryInteger(20),
  "terminal.tmux_server": (raw) => {
    if (raw !== "inherit" && raw !== "isolated") {
      throw new Error(`Invalid value for terminal.tmux_server: must be "inherit" or "isolated", got "${raw}"`);
    }
  },
  "terminal.macos_app": (raw, value) => {
    // Check the typed value: a hand-edited ["iterm2"] stringifies to a valid raw.
    if (typeof value !== "string" || (value !== "" && value !== "ghostty" && value !== "terminal" && value !== "iterm2")) {
      throw new Error(`Invalid value for terminal.macos_app: must be "", "ghostty", "terminal", or "iterm2", got "${raw}"`);
    }
  },
  "daemon.db_conflict": (raw) => {
    if (raw !== "warn" && raw !== "stop") throw new Error("daemon.db_conflict must be warn or stop");
  },
  "daemon.seat_poll_interval_ms": (raw, value) => {
    // Startup-only: the seat pollers read it once when the daemon starts. Only slower than the 1 s default, up to the
    // ceiling the structural observation's expiry allows (seat-activity-service.ts MAX_SEAT_POLL_INTERVAL_MS).
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1000 || value > 2000) {
      throw new Error("Invalid daemon.seat_poll_interval_ms: must be a whole number of milliseconds in [1000, 2000]");
    }
  },
  "daemon.identity_poll_interval_ms": (raw, value) => {
    // Startup-only: the identity reconciler reads it once when the daemon starts. Only slower than the 5 s default, up to
    // a cap on the cadence of sweep attempts, not a freshness deadline (see the MAX_IDENTITY_POLL_INTERVAL_MS comment in
    // seat-identity-reconciler.ts).
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 5000 || value > 30000) {
      throw new Error("Invalid daemon.identity_poll_interval_ms: must be a whole number of milliseconds in [5000, 30000]");
    }
  },
  "transport.draft_delivery": (raw) => {
    if (raw !== "refuse" && raw !== "deliver") throw new Error(`Invalid value for transport.draft_delivery: must be "refuse" or "deliver", got "${raw}"`);
  },
  "transcripts.lines": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
      throw new Error("Invalid transcripts.lines: must be an integer in [1, 1000000]");
    }
  },
  "transcripts.poll_interval_seconds": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 3600) {
      throw new Error("Invalid transcripts.poll_interval_seconds: must be an integer in [1, 3600]");
    }
  },
  "daemon.start_readiness_wait_seconds": (raw, coerced) => {
    // The ceiling is the Node timer bound on a caller's budget (DAEMON_START_READINESS_WAIT_MAX_SECONDS in
    // daemon-shutdown.ts): the TUI's start call can't time out later than 2^31 - 1 ms.
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isSafeInteger(coerced) || coerced < 1 || coerced > 2147464) {
      throw new Error(`Invalid value for daemon.start_readiness_wait_seconds: must be a whole number of seconds in [1, 2147464], got "${raw}"`);
    }
  },
  [QUEUE_WAIT_MAX_SECONDS_KEY]: validateQueueWaitCeiling,
  "daemon.allowed_hosts": (raw) => { const p = allowedListProblem("daemon.allowed_hosts", raw); if (p) throw new Error(p); },
  "daemon.allowed_origins": (raw) => { const p = allowedListProblem("daemon.allowed_origins", raw); if (p) throw new Error(p); },
  "daemon.slow_operations_max_bytes": positiveSafeIntegerConstraint("daemon.slow_operations_max_bytes", "bytes", 1048576),
  // At most 1000: each rotation walks every kept file's number, so the count bounds that work (the recorder's own cap too).
  "daemon.slow_operations_backups": positiveSafeIntegerConstraint("daemon.slow_operations_backups", "rotated files", 3, 1000),
  "runtime.readiness_timeout_seconds": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1 || coerced > 600) {
      throw new Error(`Invalid value for runtime.readiness_timeout_seconds: must be an integer in [1, 600], got "${raw}"`);
    }
  },
  // Range is clamped in coerceValue, not rejected here - this only guards the file-read path
  // (a hand-edited config.json) against a value of the wrong shape entirely.
  "runtime.codex.prereview_window_seconds": (_raw, coerced) => {
    if (typeof coerced !== "number" || !Number.isInteger(coerced)) {
      throw new Error("Codex pre-review window must be a whole number of seconds");
    }
  },
  // tmux trims a full pane by a tenth of the limit, so 2000 keeps the 1000-row transcript window.
  "terminal.history_limit": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isSafeInteger(coerced) || coerced < 2000 || coerced > 1_000_000) {
      throw new Error(`Invalid value for terminal.history_limit: must be an integer in [2000, 1000000], got "${raw}"`);
    }
  },
  // daemon.port had no KEY_CONSTRAINTS entry, so `rig config set daemon.port
  // 99999` stored 99999 and the next daemon start died with a raw
  // ERR_SOCKET_BAD_PORT from serve(). The check range-validates the value
  // the runtime actually consumes — the same parseInt the boot path runs on
  // OPENRIG_PORT (startServer) — rather than the raw input format, so
  // everything that resolves today keeps resolving: 7433abc, 7433.5 and
  // +7433 resolve to 7433, 1e4 to 1, 0x1D11 to 0, and a quoted in-range
  // port in config.json ("7434") stays "7434". Only ports that cannot be
  // bound are refused. 0 stays legal: checkPort treats port <= 0 as
  // "always available" and the repo's own preflight tests write
  // daemon.port = 0 on purpose. The ui.preview.* keys are deliberately
  // unconstrained: their consumers floor/clamp out-of-range values today
  // (refresh 0 disables polling on purpose; max_pins floors to 1; the
  // daemon preview route falls back to 50 lines), so tightening them here
  // would refuse input that works.
  "daemon.port": (raw, coerced) => {
    const port = parseInt(String(coerced), 10);
    if (Number.isNaN(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid value for daemon.port: must be an integer in [0, 65535], got "${raw}"`);
    }
  },
  "ui.timezone": (_raw, value) => {
    try {
      if (typeof value !== "string" || !value || /^[+-]/.test(value)) throw new Error();
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch { throw new Error("Invalid ui.timezone: use an IANA timezone such as America/Los_Angeles or Europe/London"); }
  },
  "ui.terminal.max_live_terminals": positiveIntegerConstraint("ui.terminal.max_live_terminals"),
  "health.context_pressure.warning_percent": percentageConstraint("health.context_pressure.warning_percent"),
  "health.context_pressure.critical_percent": percentageConstraint("health.context_pressure.critical_percent"),
  "policies.idle_gate_qitem.scan_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.scan_interval_seconds"),
  "policies.seat_scale.idle_threshold_minutes": (raw, value) => {
    positiveIntegerConstraint("policies.seat_scale.idle_threshold_minutes")(raw, value);
    if (typeof value !== "number" || value < 60 || value > 525600) throw new RangeError("Seat idle threshold must be 60..525600 whole minutes");
  },
  "policies.seat_scale.max_reaps_per_24h": (raw, value) => {
    // #3836 review: match the daemon reader's supported range (1..10000).
    positiveIntegerConstraint("policies.seat_scale.max_reaps_per_24h")(raw, value);
    if (typeof value !== "number" || value > 10000) throw new RangeError("Seat reap cap must be 1..10000 reaps per 24h");
  },
  "policies.seat_scale.on_demand_quiet_seconds": (raw, value) => {
    // An on-demand seat sleeps this long after its work is done: at least 30 seconds, at most a day.
    positiveIntegerConstraint("policies.seat_scale.on_demand_quiet_seconds")(raw, value);
    if (typeof value !== "number" || value < 30 || value > 86400) throw new RangeError("On-demand quiet window must be 30..86400 whole seconds");
  },
  "policies.seat_scale.protected_rigs": seatScaleRigListConstraint,
  "policies.seat_scale.opt_in_rigs": seatScaleRigListConstraint,
  "policies.idle_gate_qitem.active_wake_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.active_wake_interval_seconds"),
  "policies.idle_gate_qitem.auto_register": (raw) => {
    const v = (raw ?? "").trim();
    if (v !== "off" && v !== "all") {
      throw new Error(`Invalid value for policies.idle_gate_qitem.auto_register: must be "off" or "all", got "${raw}"`);
    }
  },
  "policies.claude_compaction.post_restore_audit_mode": (raw, value) => {
    if (value !== "separate" && value !== "with_restore") {
      throw new Error(`Invalid value for policies.claude_compaction.post_restore_audit_mode: must be "separate" or "with_restore", got "${raw}"`);
    }
  },
  // Policy threshold: integer in [1, 100]. Documented contract from
  // slice 27 README §"What the operator gets" — operator can lower to
  // e.g. 50 = compact earlier; range is 1-100 inclusive. A value of 0
  // would fire /compact on every poll tick (catastrophic without
  // default-off as backstop).
  "provider.selected": (_raw, value) => {
    if (typeof value !== "string" || !/^(|claude|codex|claude,codex|codex,claude)$/.test(value)) {
      throw new Error("Invalid provider.selected: use claude, codex, claude,codex, or an empty string for no recorded choice");
    }
  },
  "policies.claude_compaction.preparation_root": (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid policies.claude_compaction.preparation_root: use an absolute path or an empty string for the default");
    }
  },
  "policies.claude_compaction.threshold_percent": (raw, coerced) => {
    const trimmed = (raw ?? "").trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced)) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
      );
    }
    if (coerced < 1 || coerced > 100) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: must be in [1, 100], got ${coerced}`,
      );
    }
  },
  "policies.claude_compaction.live_conversation_max_delay_minutes": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0 || coerced > 60) {
      throw new Error(`Invalid value for policies.claude_compaction.live_conversation_max_delay_minutes: must be an integer in [0, 60] (0 is off), got "${raw}"`);
    }
  },
  "snapshots.periodic.interval_seconds": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim())) {
      throw new Error(
        `Invalid value for snapshots.periodic.interval_seconds: expected an integer >= 60, got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 60) {
      throw new Error(
        `Invalid value for snapshots.periodic.interval_seconds: must be >= 60, got ${raw}`,
      );
    }
  },
  "snapshots.periodic.retention_keep": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim())) {
      throw new Error(
        `Invalid value for snapshots.periodic.retention_keep: expected an integer >= 1, got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(
        `Invalid value for snapshots.periodic.retention_keep: must be >= 1, got ${raw}`,
      );
    }
  },
  // OPR.0.4.6.FS-1 W2 — retention numeric bounds. Lockstep with the daemon
  // settings-store KEY_CONSTRAINTS twin (same messages/bounds). retention.enabled
  // is a boolean (coerceValue enforces true/false) — no constraint entry.
  // Slice 15 P5 — the whoami peer bound; lockstep with the daemon twin.
  "output.rebuild_recaps": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid value for output.rebuild_recaps: must be an integer >= 0, got "${raw}"`);
    }
  },
  "output.whoami_peers": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for output.whoami_peers: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.transitions_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.transitions_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.watchdog_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.watchdog_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  // Same bound and message as the daemon twin's KEY_CONSTRAINTS entry.
  "retention.usage_samples_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.usage_samples_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.watchdog_keep_per_job": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.watchdog_keep_per_job: must be an integer >= 0, got "${raw}"`);
    }
  },
  "retention.stream_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.stream_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.stream_max_items": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.stream_max_items: must be an integer >= 1, got "${raw}"`);
    }
  },
  "stream.intake": (raw) => {
    const val = (raw ?? "").trim();
    if (val !== "off" && val !== "queue.worker" && !/^[a-zA-Z0-9\-_.]+@[a-zA-Z0-9\-_.]+$/.test(val)) {
      throw new Error(`Invalid value for stream.intake: must be "queue.worker", a canonical session (<seat>@<rig>), or "off", got "${raw}"`);
    }
  },
  // 0 (the default) keeps these events; a positive day count turns their pruning on.
  "retention.events_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.events_days: must be an integer >= 0 (0 keeps the events), got "${raw}"`);
    }
  },
  // 0 (the default) keeps closed work; a positive day count turns its erasure on (queue-erasure).
  "retention.closed_content_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.closed_content_days: must be an integer >= 0 (0 keeps the content), got "${raw}"`);
    }
  },
  "retention.exec_run_events_days": (raw, coerced) => {
    // As retention.send_log_text_days below: a saved 1e21 reads back as the same whole number, never as the 30-day default.
    const r = (raw ?? "").trim();
    if (!(/^-?\d+$/.test(r) || r === String(coerced)) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.exec_run_events_days: must be an integer >= 0 (0 keeps them), got "${raw}"`);
    }
  },
  "retention.closed_metadata_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.closed_metadata_days: must be an integer >= 0 (0 keeps the rows), got "${raw}"`);
    }
  },
  "retention.send_log_text_days": (raw, coerced) => {
    // A saved 1000000000000000000000 reads back from the file as the number 1e21, written "1e+21": the same whole number,
    // so it's kept, never swapped for the 90-day default that would remove text this setting keeps.
    const r = (raw ?? "").trim();
    if (!(/^-?\d+$/.test(r) || r === String(coerced)) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.send_log_text_days: must be an integer >= 0 (0 keeps the text), got "${raw}"`);
    }
  },
  // Empty (the default) keeps no erasure ledger; otherwise an absolute file path, kept outside the backed-up data.
  "retention.erasure_ledger": (raw) => {
    const value = (raw ?? "").trim();
    if (value !== "" && !value.startsWith("/")) {
      throw new Error(`Invalid value for retention.erasure_ledger: must be empty or an absolute file path, got "${raw}"`);
    }
  },
  "retention.batch_size": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.batch_size: must be an integer >= 1, got "${raw}"`);
    }
  },
  "queue.pickup_stall_threshold_minutes": positiveIntegerConstraint("queue.pickup_stall_threshold_minutes"),
  "queue.stuck_sweep_interval_seconds": positiveIntegerConstraint("queue.stuck_sweep_interval_seconds"),
  "queue.stuck_sweep_unclaimed_age_minutes": positiveIntegerConstraint("queue.stuck_sweep_unclaimed_age_minutes"),
  "queue.stuck_sweep_max_rows_per_pass": nonNegativeIntegerConstraint("queue.stuck_sweep_max_rows_per_pass"),
  // S01 — wake-or-escalate ladder knobs (same positive-integer contract).
  "queue.wake_retry_interval_seconds": positiveIntegerConstraint("queue.wake_retry_interval_seconds"),
  "queue.wake_retry_cap": positiveIntegerConstraint("queue.wake_retry_cap"),
  "queue.wake_unconfirmed_window_minutes": positiveIntegerConstraint("queue.wake_unconfirmed_window_minutes"),
  "queue.wake_swap_grace_seconds": positiveIntegerConstraint("queue.wake_swap_grace_seconds"),
  "queue.wake_human_rung": wakeHumanRungConstraint,
  // Slice 22 — every rig process resolves the same folder, whatever its cwd.
  "decisions.template_dir": (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid decisions.template_dir: use an absolute path, or an empty string for the shipped templates only");
    }
  },
  "files.studio_socket": (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid files.studio_socket: use the absolute path of the Studio Files service's socket, or an empty string for none");
    }
  },
  // rig acp serve's receiver when --to isn't given: a team seat, member@rig, or empty for none.
  "acp.to": (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && !/^[^@\s]+@[^@\s]+$/.test(value))) {
      throw new Error("Invalid acp.to: use the seat that receives your ACP tasks as member@rig, or an empty string for none");
    }
  },
};

function validateKeyConstraints(key: ValidKey, raw: string, coerced: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (check) check(raw, coerced);
}

// Slice 27 BLOCKING-FIX-2 — shared coerce + validate, used by every
// surface that turns operator-supplied input into a typed config value:
// set() (CLI + daemon write paths), resolveOne env-source branch, and
// (indirectly via validateTypedValue) the resolveOne file-source branch.
// Per banked feedback_audit_every_layer_function_and_module_constants:
// validation must run at every LAYER that ingests untrusted input, not
// just at write-time.
function coerceAndValidate(key: ValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const coerced = coerceValue(key, raw, workspaceRoot);
  validateKeyConstraints(key, raw, coerced);
  return coerced;
}

// File-source values arrive already typed (JSON-parsed). The constraint
// closure expects (raw, coerced) to drive its regex check too; pass the
// stringified value so a string-typed file value (e.g., "80abc" written
// directly into config.json) still trips the regex.

/** policies.claude_compaction.enabled as read from config.json (#4364): the exact spellings true, "true", 1 and "1" are on, and
 *  false, "false", 0 and "0" are off. Any other value keeps its effect from before this rule, on (a JavaScript truthy
 *  value), with a warning that the setting should be a JSON boolean. Missing, null and "" never reach here (they fall back
 *  to off). Lockstep with the other reader. */
export function claudeCompactionEnabledFromFile(value: unknown): { value: unknown; warning?: string } {
  if (value === true || value === "true" || value === 1 || value === "1") return { value: true };
  if (value === false || value === "false" || value === 0 || value === "0") return { value: false };
  // Any other value keeps exactly the effect it had: the value itself, which OpenRig's own check reads by truthiness and the
  // launcher's strict check (=== true) doesn't read as an opt-in, so Claude's own idle compaction stays. Its description
  // never throws (a value too deep to serialize is named by its type).
  let shown: string;
  try { shown = JSON.stringify(value) ?? String(value); } catch { shown = Array.isArray(value) ? "an array" : `a ${typeof value}`; }
  if (shown.length > 80) shown = Array.isArray(value) ? "an array" : `a ${typeof value}`;
  return { value, warning: `file value for policies.claude_compaction.enabled is ${shown}, not a JSON boolean; `
    + `it keeps its effect from before (OpenRig's own compaction reads it as ${value ? "on" : "off"}; Claude's own idle compaction stays). `
    + "Write true or false (rig config set policies.claude_compaction.enabled true|false)" };
}

/** The warning above, printed once per distinct text in this process, not on every policy read. */
const warnedCompactionValues = new Set<string>();
function warnCompactionValueOnce(prefix: string, warning: string): void {
  if (warnedCompactionValues.has(warning)) return;
  warnedCompactionValues.add(warning);
  process.stderr.write(`${prefix} ${warning}\n`);
}

function validateTypedFileValue(key: ValidKey, value: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (!check) return;
  const raw = typeof value === "string" ? value : String(value);
  check(raw, value);
}

export type SettingSource = "env" | "file" | "default";

export interface ResolvedSetting {
  value: string | number | boolean;
  source: SettingSource;
  defaultValue: string | number | boolean;
}

export interface ContextPressurePolicyState {
  warning: ResolvedSetting;
  critical: ResolvedSetting;
  rejectedPair: { warning: number; critical: number } | null;
}

export class ConfigStore {
  readonly configPath: string;

  constructor(configPath?: string) {
    // GHOST-STAGE (d): the config default WRITE target must be the CANONICAL path the daemon READS
    // (getOpenRigHome/config.json), NOT the existence-based getCompatibleOpenRigPath which prefers a
    // legacy ~/.rigged/config.json when canonical is absent. That divergence let `rig config set`
    // report success while writing a stale operator SIDECAR the daemon never reads (accept-and-drop
    // family). Reads align to canonical too — the daemon already ignores ~/.rigged.
    this.configPath = configPath ?? getDefaultOpenRigPath("config.json");
  }

  // GHOST-STAGE (d): verify-readback + fail-loud. After a write, RE-READ the file we wrote
  // (this.configPath) and confirm the value actually persisted. For the DEFAULT store this path is
  // the CANONICAL config the daemon reads (getOpenRigHome/config.json — the constructor no longer
  // resolves the legacy ~/.rigged sidecar), so a persisted read here IS proof the daemon sees it.
  // A read-back MISMATCH means the write silently did not take — we REFUSE loudly rather than report
  // a phantom success (the accept-and-drop / config-set-success-without-persist class).
  /** Publish a complete config without truncating the previous usable file. */
  private writeConfig(content: string): void {
    writeTextAtomically(this.configPath, content, "config");
  }

  private verifyPersisted(keyPath: string[], expected: unknown): void {
    let reread: Record<string, unknown>;
    try {
      reread = JSON.parse(readFileSync(this.configPath, "utf-8")) as Record<string, unknown>;
    } catch (e) {
      throw new Error(
        `config write did NOT persist: could not read it back at ${this.configPath} (${(e as Error).message}). ` +
          `Refusing to report success — the change did not take.`,
      );
    }
    const got = getNestedValue(reread, keyPath);
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      throw new Error(
        `config write did NOT persist to ${this.configPath}: it still shows ${JSON.stringify(got)} for ` +
          `[${keyPath.join(".")}] (expected ${JSON.stringify(expected)}). Refusing to report a phantom success.`,
      );
    }
  }

  resolve(): RiggedConfig {
    const fileConfig = this.readConfigFile();

    // Workspace root must be resolved first so derived per-subdir
    // defaults can use it.
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;

    const v = (key: ValidKey) =>
      this.resolveOne(key, fileConfig, workspaceRoot).value;

    return {
      daemon: {
        port: v("daemon.port") as number,
        host: v("daemon.host") as string,
        dbConflict: v("daemon.db_conflict") as "warn" | "stop",
        seatPollIntervalMs: v("daemon.seat_poll_interval_ms") as number,
        identityPollIntervalMs: v("daemon.identity_poll_interval_ms") as number,
        startReadinessWaitSeconds: v("daemon.start_readiness_wait_seconds") as number,
        queueWaitMaxSeconds: Number(v(QUEUE_WAIT_MAX_SECONDS_KEY)),
        allowedHosts: v("daemon.allowed_hosts") as string,
        allowedOrigins: v("daemon.allowed_origins") as string,
        slowOperationsMaxBytes: v("daemon.slow_operations_max_bytes") as number,
        slowOperationsBackups: v("daemon.slow_operations_backups") as number,
      },
      host: {
        selected: v("host.selected") as string,
        name: v("host.name") as string,
      },
      db: {
        path: v("db.path") as string,
      },
      transcripts: {
        enabled: v("transcripts.enabled") as boolean,
        path: v("transcripts.path") as string,
        lines: v("transcripts.lines") as number,
        pollIntervalSeconds: v("transcripts.poll_interval_seconds") as number,
      },
      workspace: {
        root: workspaceRoot,
        slicesRoot: v("workspace.slices_root") as string,
        steeringPath: v("workspace.steering_path") as string,
        specsRoot: v("workspace.specs_root") as string,
        projectsRoot: v("workspace.projects_root") as string,
        catalogPath: v("workspace.catalog_path") as string,
        operatorSeatName: v("workspace.operator_seat_name") as string,
      },
      topology: {
        root: v("topology.root") as string,
      },
      context: {
        root: v("context.root") as string,
        systemWorld: v("context.system_world") as string,
      },
      specs: { builtinsVisible: v("specs.builtins_visible") as boolean },
      skills: {
        root: v("skills.root") as string,
        routerLine: { enabled: v("skills.router_line.enabled") as boolean },
        coreLeaveOut: v("skills.core_leave_out") as string,
      },
      onboarding: {
        defaultPack: {
          enabled: v("onboarding.default_pack.enabled") as boolean,
        },
      },
      health: {
        contextPressure: {
          warningPercent: v("health.context_pressure.warning_percent") as number,
          criticalPercent: v("health.context_pressure.critical_percent") as number,
        },
      },
      files: {
        allowlist: v("files.allowlist") as string,
        studioSocket: v("files.studio_socket") as string,
      },
      progress: {
        scanRoots: v("progress.scan_roots") as string,
      },
      press: { enabled: v("press.enabled") as boolean },
      ui: {
        enabled: v("ui.enabled") as boolean,
        topologyRemoteSeats: v("ui.topology_remote_seats") as boolean,
        timezone: v("ui.timezone") as string,
        terminal: { maxLiveTerminals: v("ui.terminal.max_live_terminals") as number },
        preview: {
          refreshIntervalSeconds: v("ui.preview.refresh_interval_seconds") as number,
          maxPins: v("ui.preview.max_pins") as number,
          defaultLines: v("ui.preview.default_lines") as number,
        },
      },
      recovery: {
        autoDriveProviderPrompts: v("recovery.auto_drive_provider_prompts") as boolean,
        providerAuthEnvAllowlist: v("recovery.provider_auth_env_allowlist") as string,
      },
      agents: {
        advisorSession: v("agents.advisor_session") as string,
        operatorSession: v("agents.operator_session") as string,
      },
      feed: {
        subscriptions: {
          actionRequired: v("feed.subscriptions.action_required") as boolean,
          approvals: v("feed.subscriptions.approvals") as boolean,
          shipped: v("feed.subscriptions.shipped") as boolean,
          progress: v("feed.subscriptions.progress") as boolean,
          auditLog: v("feed.subscriptions.audit_log") as boolean,
        },
      },
      launch: { nonInterruptive: v("launch.non_interruptive") as boolean, codexLoginShell: v("launch.codex_login_shell") as boolean, claudeSideload: v("launch.claude_sideload") as boolean },
      runtime: {
        readinessTimeoutSeconds: v("runtime.readiness_timeout_seconds") as number,
        codex: {
          hooksEnabled: v("runtime.codex.hooks_enabled") as boolean,
          prereviewWindowSeconds: v("runtime.codex.prereview_window_seconds") as number,
        },
      },
      policies: {
        claudeCompaction: {
          preparationRoot: v("policies.claude_compaction.preparation_root") as string,
          enabled: v("policies.claude_compaction.enabled") as boolean,
          thresholdPercent: v("policies.claude_compaction.threshold_percent") as number,
          preCompactInstruction: v("policies.claude_compaction.pre_compact_instruction") as string,
          compactInstruction: v("policies.claude_compaction.compact_instruction") as string,
          messageInline: v("policies.claude_compaction.message_inline") as string,
          messageFilePath: v("policies.claude_compaction.message_file_path") as string,
          postRestoreAuditInstruction: v("policies.claude_compaction.post_restore_audit_instruction") as string,
          postRestoreAuditMode: v("policies.claude_compaction.post_restore_audit_mode") === "with_restore" ? "with_restore" : "separate",
          liveConversationMaxDelayMinutes: v("policies.claude_compaction.live_conversation_max_delay_minutes") as number,
        },
        seatScale: {
          enabled: v("policies.seat_scale.enabled") === true,
          observe: v("policies.seat_scale.observe") === true,
          idleThresholdMinutes: Number(v("policies.seat_scale.idle_threshold_minutes")),
          maxReapsPer24h: Number(v("policies.seat_scale.max_reaps_per_24h")),
          onDemandQuietSeconds: Number(v("policies.seat_scale.on_demand_quiet_seconds")),
          protectedRigs: String(v("policies.seat_scale.protected_rigs")),
          optInRigs: String(v("policies.seat_scale.opt_in_rigs")),
        },
        idleGateQitem: {
          scanIntervalSeconds: v("policies.idle_gate_qitem.scan_interval_seconds") as number,
          activeWakeIntervalSeconds: v("policies.idle_gate_qitem.active_wake_interval_seconds") as number,
          autoRegister: v("policies.idle_gate_qitem.auto_register") as string,
          optInSessions: v("policies.idle_gate_qitem.opt_in_sessions") as string,
        },
      },
      snapshots: {
        periodic: {
          enabled: v("snapshots.periodic.enabled") as boolean,
          intervalSeconds: v("snapshots.periodic.interval_seconds") as number,
          retentionKeep: v("snapshots.periodic.retention_keep") as number,
        },
      },
      terminal: {
        statusBar: v("terminal.status_bar") as boolean,
        tmuxServer: v("terminal.tmux_server") as "inherit" | "isolated",
        historyLimit: v("terminal.history_limit") as number,
        fixedGeometry: v("terminal.fixed_geometry") as boolean,
        inheritTmuxEnvironment: v("terminal.inherit_tmux_environment") as boolean,
        macosApp: v("terminal.macos_app") as "" | "ghostty" | "terminal" | "iterm2",
      },
      output: {
        compact: v("output.compact") as boolean,
        whoamiPeers: v("output.whoami_peers") as number,
        rebuildRecaps: Number(v("output.rebuild_recaps")),
      },
      provider: {
        usageWindows: v("provider.usage_windows") as boolean,
        selected: v("provider.selected") as string,
      },
      bundle: { servicesEnabled: v("bundle.services_enabled") as boolean },
      usage: {
        piCostFacts: v("usage.pi_cost_facts") as boolean,
        piOpenRouterCharge: v("usage.pi_openrouter_charge") as boolean,
      },
      transport: this.resolveTransport(fileConfig),
      decisions: {
        enabled: v("decisions.enabled") as boolean,
        consumers: v("decisions.consumers") as string,
        templateDir: v("decisions.template_dir") as string,
      },
      acp: { to: v("acp.to") as string },
      retention: {
        enabled: v("retention.enabled") as boolean,
        recapsKeep: Number(v("retention.recaps_keep")),
        transitionsDays: v("retention.transitions_days") as number,
        watchdogDays: v("retention.watchdog_days") as number,
        usageSamplesDays: v("retention.usage_samples_days") as number,
        watchdogKeepPerJob: v("retention.watchdog_keep_per_job") as number,
        streamDays: v("retention.stream_days") as number,
        streamMaxItems: v("retention.stream_max_items") as number,
        execRunEventsDays: v("retention.exec_run_events_days") as number,
        eventsDays: v("retention.events_days") as number,
        closedContentDays: v("retention.closed_content_days") as number,
        closedMetadataDays: v("retention.closed_metadata_days") as number,
        sendLogTextDays: v("retention.send_log_text_days") as number,
        erasureLedger: v("retention.erasure_ledger") as string,
        batchSize: v("retention.batch_size") as number,
      },
      queue: {
        pickupStallThresholdMinutes: v("queue.pickup_stall_threshold_minutes") as number,
        stuckSweepIntervalSeconds: v("queue.stuck_sweep_interval_seconds") as number,
        stuckSweepUnclaimedAgeMinutes: v("queue.stuck_sweep_unclaimed_age_minutes") as number,
        stuckSweepMaxRowsPerPass: v("queue.stuck_sweep_max_rows_per_pass") as number,
        wakeRetryIntervalSeconds: v("queue.wake_retry_interval_seconds") as number,
        wakeRetryCap: v("queue.wake_retry_cap") as number,
        wakeUnconfirmedWindowMinutes: v("queue.wake_unconfirmed_window_minutes") as number,
        wakeSwapGraceSeconds: v("queue.wake_swap_grace_seconds") as number,
        wakeHumanRung: v("queue.wake_human_rung") as string,
      },
      stream: {
        intake: v("stream.intake") as string,
      },
    };
  }

  resolveTransport(fileConfig = this.readConfigFile()): RiggedConfig["transport"] {
    const v = (key: ValidKey) => this.resolveOne(key, fileConfig, DEFAULT_WORKSPACE_ROOT).value;
    return {
      localUserGuard: v("transport.local_user_guard") === true,
      verifyInputBox: v("transport.verify_input_box") === true,
      draftDelivery: v("transport.draft_delivery") === "deliver" ? "deliver" : "refuse",
      // #4169 review: the daemon accepts boolean or "true"/"false" strings for this key;
      // normalize here so a file-written string doesn't read as truthy-enabled.
      retryEnabled: v("transport.retry_enabled") === true || v("transport.retry_enabled") === "true",
      retryBaseMs: Number(v("transport.retry_base_ms")),
      retryCapMs: Number(v("transport.retry_cap_ms")),
      retryAttempts: Number(v("transport.retry_attempts")),
    };
  }

  /**
   * Resolve a single key with its source. Used by the daemon HTTP route
   * + UI Settings panel for honest provenance display (env / file /
   * default).
   */
  resolveWithSource(key: string): ResolvedSetting {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic class resolves file-or-default (no env in v1).
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const fcDyn = this.readConfigFile();
      const fileVal = getNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"]);
      if (typeof fileVal === "boolean") return { value: fileVal, source: "file", defaultValue: false };
      return { value: false, source: "default", defaultValue: false };
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const fileConfig = this.readConfigFile();
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    return this.resolveOne(key, fileConfig, workspaceRoot);
  }

  /**
   * Read a validated file declaration without environment overrides or default
   * substitution (#5009: resolveWithSource reports only the winning layer, so an
   * env value can hide whether the file declared anything). Same file-branch
   * validation as the resolver; paired-key cross-validation (context pressure)
   * remains resolveWithSource's job.
   */
  resolveFileValue(key: string): string | number | boolean | undefined {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const fileVal = getNestedValue(this.readConfigFile(), ["feed", "subscriptions", feedHost.hostId, "enabled"]);
      return typeof fileVal === "boolean" ? fileVal : undefined;
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const fileConfig = this.readConfigFile();
    // Same workspace-root derivation as resolveWithSource, so legacy-default
    // detection in the file branch answers identically on both paths.
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    return this.resolveFileValueFromConfig(key, fileConfig, workspaceRoot);
  }

  /** #5755: the file's own daemon.port (what resolveFileValue gives) and the daemon host and port resolve() gives, from ONE
   *  read of the config file, so a file that changes or goes away in between can't mix two versions of it. */
  resolveDaemonFromOneRead(): { filePort: string | number | boolean | undefined; host: string; port: number } {
    const fileConfig = this.readConfigFile();
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    return {
      filePort: this.resolveFileValueFromConfig("daemon.port", fileConfig, workspaceRoot),
      host: this.resolveOne("daemon.host", fileConfig, workspaceRoot).value as string,
      port: this.resolveOne("daemon.port", fileConfig, workspaceRoot).value as number,
    };
  }

  /** Resolve all valid keys with sources. Convenience for the UI. */
  resolveAllWithSource(): Record<ValidKey, ResolvedSetting> {
    const fileConfig = this.readConfigFile();
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    const out = {} as Record<ValidKey, ResolvedSetting>;
    for (const key of VALID_KEYS) {
      out[key] = this.resolveOne(key, fileConfig, workspaceRoot);
    }
    return out;
  }

  /** Inspect resolved context-pressure policy and whether an inverted pair was rejected. */
  resolveContextPressurePolicyState(
    fileConfig?: Record<string, unknown>,
    workspaceRoot?: string,
  ): ContextPressurePolicyState {
    const fc = fileConfig ?? this.readConfigFile();
    const wr = workspaceRoot ?? (this.resolveOne("workspace.root", fc, DEFAULT_WORKSPACE_ROOT).value as string);
    return this.resolveContextPressureStateRaw(fc, wr);
  }

  private resolveContextPressureStateRaw(
    fileConfig: Record<string, unknown>,
    workspaceRoot: string,
  ): ContextPressurePolicyState {
    const warningKey = "health.context_pressure.warning_percent" as const;
    const criticalKey = "health.context_pressure.critical_percent" as const;
    const warning = this.resolveOneUnpaired(warningKey, fileConfig, workspaceRoot);
    const critical = this.resolveOneUnpaired(criticalKey, fileConfig, workspaceRoot);
    if ((warning.value as number) < (critical.value as number)) {
      return { warning, critical, rejectedPair: null };
    }
    return {
      warning,
      critical,
      rejectedPair: { warning: warning.value as number, critical: critical.value as number },
    };
  }

  private resolveOne(key: ValidKey, fileConfig: Record<string, unknown>, workspaceRoot: string): ResolvedSetting {
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      return this.resolveContextPressurePair(fileConfig, workspaceRoot)[key];
    }
    return this.resolveOneUnpaired(key, fileConfig, workspaceRoot);
  }

  private resolveContextPressurePair(
    fileConfig: Record<string, unknown>,
    workspaceRoot: string,
  ): Record<"health.context_pressure.warning_percent" | "health.context_pressure.critical_percent", ResolvedSetting> {
    const warningKey = "health.context_pressure.warning_percent" as const;
    const criticalKey = "health.context_pressure.critical_percent" as const;
    const state = this.resolveContextPressureStateRaw(fileConfig, workspaceRoot);
    if (!state.rejectedPair) {
      return { [warningKey]: state.warning, [criticalKey]: state.critical };
    }
    process.stderr.write(
      `[openrig-config] context-pressure policy rejected: warning (${state.warning.value}) must be less than critical (${state.critical.value}); falling back to 95/99 defaults\n`,
    );
    return {
      [warningKey]: { value: 95, source: "default", defaultValue: 95 },
      [criticalKey]: { value: 99, source: "default", defaultValue: 99 },
    };
  }

  private resolveOneUnpaired(key: ValidKey, fileConfig: Record<string, unknown>, workspaceRoot: string): ResolvedSetting {
    const defaultValue = getDefaultValue(key, workspaceRoot);
    // These lists use environment presence at boot, including an empty value that clears the saved list.
    const allowedListEnv = key === "daemon.allowed_hosts" || key === "daemon.allowed_origins"
      ? process.env[ENV_MAP[key].primary] : undefined;
    if (allowedListEnv !== undefined) return { value: allowedListEnv, source: "env", defaultValue };
    // 1. Environment variable — validate. On invalid env, drop the
    //    override and fall through to file/default (safer-failure than
    //    crashing or accepting a bad value). Warn so the operator sees
    //    the misconfigured env on stderr.
    const envVal = readOpenRigEnv(ENV_MAP[key].primary, ENV_MAP[key].legacy);
    if (envVal !== undefined && envVal !== "") {
      try {
        return { value: coerceAndValidate(key, envVal, workspaceRoot), source: "env", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        // The slow-operation log's two settings: a value that isn't valid takes that value's default, not the saved one
        // (twin of the daemon store; the recorder's contract: a bad value falls back to its default, never clamped).
        if (key === "daemon.slow_operations_max_bytes" || key === "daemon.slow_operations_backups") {
          process.stderr.write(`[openrig-config] env override for ${key} rejected: ${reason}; using the default ${defaultValue}\n`);
          return { value: defaultValue, source: "default", defaultValue };
        }
        process.stderr.write(
          `[openrig-config] env override for ${key} rejected: ${reason}; falling back to file/default\n`,
        );
      }
    }
    // 2. Config file
    const fileVal = this.resolveFileValueFromConfig(key, fileConfig, workspaceRoot);
    if (fileVal !== undefined) return { value: fileVal, source: "file", defaultValue };
    // 3. Default
    return { value: defaultValue, source: "default", defaultValue };
  }

  private resolveFileValueFromConfig(
    key: ValidKey,
    fileConfig: Record<string, unknown>,
    workspaceRoot: string,
  ): string | number | boolean | undefined {
    const fileVal = getNestedValue(fileConfig, KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") {
      const legacyDefault = deriveLegacyWorkspaceDefault(key, workspaceRoot);
      if (legacyDefault !== null && matchesLegacyWorkspaceDefault(fileVal, legacyDefault)) {
        return undefined;
      }
      if (key === "policies.claude_compaction.enabled") {
        const read = claudeCompactionEnabledFromFile(fileVal);
        if (read.warning) warnCompactionValueOnce("[openrig-config]", read.warning);
        return read.value as string | number | boolean;
      }
      // Validate the file-source value too. Hand-edited config.json with
      // a bad threshold (e.g. thresholdPercent: 0 or "80abc") falls back
      // to default rather than poisoning the trigger contract.
      try {
        validateTypedFileValue(key, fileVal as string | number | boolean);
        return fileVal as string | number | boolean;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[openrig-config] file value for ${key} rejected: ${reason}; falling back to default\n`,
        );
      }
    }
    return undefined;
  }

  get(key: string): string | number | boolean {
    return this.resolveWithSource(key).value;
  }

  set(key: string, value: string): void {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: the registered dynamic class is accepted; every other
    // unknown key keeps the reject-loud behavior below byte-for-byte.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const coercedDyn = coerceFeedHostSubscriptionValue(key, value);
      const fcDyn = this.readConfigFile();
      setNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      mkdirSync(dirname(this.configPath), { recursive: true });
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      this.verifyPersisted(["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      return;
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const fileConfig = this.readConfigFile();
    const workspaceRoot = (getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined)
      || readOpenRigEnv(ENV_MAP["workspace.root"].primary, ENV_MAP["workspace.root"].legacy)
      || DEFAULT_WORKSPACE_ROOT;
    const coerced = coerceAndValidate(key, value, workspaceRoot);
    setNestedValue(fileConfig, KEY_TO_PATH[key], coerced);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      const warning = getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.warning_percent"])
        ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot);
      const critical = getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.critical_percent"])
        ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot);
      if ((warning as number) >= (critical as number)) {
        throw new Error(`Invalid context-pressure policy for the config-file pair: warning (${warning}) must be less than critical (${critical}). Unset file values use defaults; environment overrides apply when each process resolves configuration and are not part of this check.`);
      }
    }
    mkdirSync(dirname(this.configPath), { recursive: true });
    this.writeConfig(JSON.stringify(fileConfig, null, 2) + "\n");
    this.verifyPersisted(KEY_TO_PATH[key], coerced);
  }

  /**
   * Clear an override. Without a key argument, deletes the whole config
   * file (revert all to defaults). With a key, removes just that key
   * from the config file.
   */
  reset(key?: string): void {
    if (key === undefined) {
      try { unlinkSync(this.configPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return;
    }
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic-class reset removes the whole host node.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      if (!existsSync(this.configPath)) return;
      const fcDyn = this.readConfigFile();
      const subsParent = getNestedValue(fcDyn, ["feed", "subscriptions"]) as Record<string, unknown> | undefined;
      if (subsParent && feedHost.hostId in subsParent) delete subsParent[feedHost.hostId];
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      return;
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    if (!existsSync(this.configPath)) return;
    const fileConfig = this.readConfigFile();
    const parts = KEY_TO_PATH[key];
    const parentParts = parts.slice(0, -1);
    const leaf = parts[parts.length - 1]!;
    const parent = getNestedValue(fileConfig, parentParts) as Record<string, unknown> | undefined;
    if (parent && leaf in parent) {
      delete parent[leaf];
      if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
        const workspaceRoot = (getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined)
          || readOpenRigEnv(ENV_MAP["workspace.root"].primary, ENV_MAP["workspace.root"].legacy)
          || DEFAULT_WORKSPACE_ROOT;
        const warning = getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.warning_percent"])
          ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot);
        const critical = getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.critical_percent"])
          ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot);
        if ((warning as number) >= (critical as number)) {
          throw new Error(`Invalid context-pressure policy for the config-file pair: warning (${warning}) must be less than critical (${critical}). Unset file values use defaults; environment overrides apply when each process resolves configuration and are not part of this check.`);
        }
      }
      pruneEmptyAncestors(fileConfig, parentParts);
    }
    this.writeConfig(JSON.stringify(fileConfig, null, 2) + "\n");
  }

  private readConfigFile(): Record<string, unknown> {
    let parsed: Record<string, unknown> = {};
    if (existsSync(this.configPath)) {
      const raw = readFileSync(this.configPath, "utf-8");
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error(
          `Config file at ${this.configPath} is malformed. Fix the JSON or reset with: rig config reset`
        );
      }
    }
    assertNoRemovedContextSetting(parsed);
    return parsed;
  }
}

// --- User Settings v0: named-pair decoder ---
//
// `files.allowlist` and `progress.scan_roots` are stored as the same
// comma-separated `name:/abs/path` strings UEP introduced via env var.
// This helper decodes the raw string into structured pairs. Invalid
// entries (no colon, empty name/path) are silently skipped per UEP
// convention; duplicate names: last wins.

export interface NamedPair {
  name: string;
  path: string;
}

export function parseNamedPairs(raw: string): NamedPair[] {
  if (!raw || !raw.trim()) return [];
  const out = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const name = trimmed.slice(0, colon).trim();
    const rawPath = trimmed.slice(colon + 1).trim();
    if (!name || !rawPath) continue;
    out.set(name, rawPath);
  }
  return Array.from(out.entries()).map(([name, path]) => ({ name, path }));
}
