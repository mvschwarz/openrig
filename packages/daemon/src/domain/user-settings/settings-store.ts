// User Settings v0 — daemon-side settings store.
//
// The CLI's @openrig/cli ConfigStore is the canonical write surface
// (operator + agent edit via `rig config`). The daemon needs read+write
// access too — for the UI's System drawer Settings panel + the daemon
// HTTP route at /api/config. Rather than depend on the CLI package
// (which would require workspace exports + a dist build), this module
// duplicates the small, stable resolution + write logic. The constants
// (VALID_KEYS, ENV_MAP, KEY_TO_PATH) are kept in lockstep with
// cli/src/config-store.ts via cross-package tests.
//
// Storage: same single source of truth at ~/.openrig/config.json.
// Resolution: same env > file > default precedence. Decoded helpers
// (parseNamedPairs / resolveAllowlist / resolveProgressScanRoots /
// resolveWorkspacePaths) project the raw strings into structured data
// the daemon's UEP routes + Slice Story View consume.

import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, lstatSync, readlinkSync, realpathSync, statSync, chmodSync, chownSync, openSync, closeSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { DEFAULT_QUEUE_WAIT_MAX_SECONDS, QUEUE_WAIT_MAX_SECONDS_KEY, validateQueueWaitCeiling } from "../../queue-wait-settings.js";
import { isIP } from "node:net";
import { getOpenRigHome, userHome } from "../../openrig-compat.js";

const DEFAULT_CONFIG_PATH = path.join(
  getOpenRigHome(),
  "config.json",
);

const DEFAULT_WORKSPACE_ROOT = path.join(
  getOpenRigHome(),
  "workspace",
);

// OPR.0.5.3.6 D1/D2 — the topology tree's derived default. The instance
// altitude is the TOP of this root: <root>/<CHAIN>.md, then
// <root>/rigs/<rig>/<CHAIN>.md, then <root>/rigs/<rig>/seats/<seat>/<CHAIN>.md.
const DEFAULT_TOPOLOGY_ROOT = path.join(
  getOpenRigHome(),
  "topology",
);

// OPR.0.5.9.5 Wave B — canonical addressable context library.
const DEFAULT_CONTEXT_ROOT = path.join(
  getOpenRigHome(),
  "context",
);

const DEFAULT_SKILLS_ROOT = path.join(
  getOpenRigHome(),
  "skills",
);

/** OPR.0.5.3.6 — the LEGACY topology location, ruled an arbitrary folder
 *  (founder, 2026-08-14) but kept readable so pre-convention rigs migrate
 *  instead of flag-daying. Resolves where legacy code ACTUALLY wrote —
 *  mirroring the codex adapter's shared-docs precedent (OPENRIG_SHARED_DOCS_ROOT
 *  env, else the literal ~/.openrig/shared-docs), NOT $OPENRIG_HOME: boxes with
 *  a non-default home still carry their legacy tree at ~/.openrig/shared-docs.
 *  This helper is the ONE home for the literal: walkers call it for their
 *  fallback and must emit the named advisory when a read resolves here. */
export function resolveLegacyTopologyRigsRoot(): string {
  const sharedDocsRoot = process.env["OPENRIG_SHARED_DOCS_ROOT"]?.trim()
    || path.join(userHome(), ".openrig", "shared-docs");
  return path.join(sharedDocsRoot, "rigs");
}

export const SETTINGS_VALID_KEYS = [
  "daemon.port",
  "daemon.host",
  "daemon.db_conflict",
  // #2687: the cadence of the seat-activity and structural-activity pollers; startup-only, read once at daemon start.
  "daemon.seat_poll_interval_ms",
  // #3146: the cadence of the seat identity reconciler; startup-only, read once at daemon start.
  "daemon.identity_poll_interval_ms",
  // #3637: how long a start waits for its child's readiness (rig daemon start, rig start, rig up, the TUI); read by
  // each start, not by the running daemon. Twin of the CLI key.
  "daemon.start_readiness_wait_seconds",
  QUEUE_WAIT_MAX_SECONDS_KEY,
  // The browser boundary's two allowlists, saved (target names and browser origins the daemon accepts, such as the name an HTTPS
  // entrance serves it under). Read once at daemon start; OPENRIG_ALLOWED_HOSTS / OPENRIG_ALLOWED_ORIGINS win whenever set, even
  // to "" (server.ts). Twins of the CLI keys.
  "daemon.allowed_hosts",
  "daemon.allowed_origins",
  // The slow-operation log's size before it rotates and how many rotated files it keeps (logs/slow-operations.jsonl, .1,
  // .2, ...). Read once when the recorder starts at daemon start; defaults 1048576 bytes and 3 (at most 1000). Twins of the CLI keys.
  "daemon.slow_operations_max_bytes",
  "daemon.slow_operations_backups",
  // OPR.0.4.6.MH1 FR-1 — the persisted host-selection pointer, ONE
  // static key, lockstep with cli/src/config-store.ts VALID_KEYS (the
  // twins parity test pins both). Default "local" (unset ≡ local host).
  // Value registry-validation lives at the `rig host select` verb.
  "host.selected",
  // OPR.0.4.6.MH1 FR-4 — the own-host display name (arch Ruling 1: home =
  // the settings twins, never hosts.yaml). Default "localhost".
  "host.name",
  // OPR.0.4.6.WF5 FR-2 — the host-level maturity-dial default (arch config
  // ruling: the MH-1 dynamic-key pattern class). "orchestrator" |
  // "human_only"; unset ≡ the orchestrator-first engine default. Consumed
  // at exception-item creation only — dial flips are never retroactive.
  "workflow.exception_routing",
  "db.path",
  "transcripts.enabled",
  "transcripts.path",
  // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
  // SC-29 EXCEPTION #4 allowlist sub-piece (lockstep with
  // cli/src/config-store.ts).
  "transcripts.lines",
  "transcripts.poll_interval_seconds",
  "workspace.root",
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  // OPR.0.5.3.6 D1 — the TOPOLOGY tree root (instance altitude at its top,
  // rigs/<rig>/seats/<seat> beneath). Derived default $OPENRIG_HOME/topology;
  // keying to the home makes the ~/.openrig-vs-$OPENRIG_HOME split a
  // non-question (a box with two homes is two instances, each with its own
  // topology tree). Legacy shared-docs/rigs stays readable as a fallback WITH
  // a named advisory — resolveLegacyTopologyRigsRoot below is the one home
  // for that literal, so walkers carry none. Lockstep with the CLI
  // config-store twin (each side's parity test pins its own list).
  "topology.root",
  // OPR.0.5.9.5 Wave B — canonical context library; old key is refused.
  "context.root",
  "context.system_world",
  "specs.builtins_visible",
  "skills.root",
  // OPR.0.7.0.13 (router): the person's recorded yes to OpenRig's one-line seat-skills bootstrap in AGENTS.md / CLAUDE.md.
  "skills.router_line.enabled",
  // openrig-core skills this machine leaves out of its vendored plugin copy (plugin-vendor-service.ts).
  "skills.core_leave_out",
  "onboarding.default_pack.enabled",
  "launch.non_interruptive",
  "launch.codex_login_shell",
  // #3245: off for a Claude login whose managed settings set disableSideloadFlags. A Claude seat then starts without
  // CLAUDE_CODE_PLUGIN_DIRS, which that setting refuses; read at each launch. Twin of the CLI key.
  "launch.claude_sideload",
  "health.context_pressure.warning_percent",
  "health.context_pressure.critical_percent",
  "files.allowlist",
  // The local Studio Files service's unix socket: the allowlisted roots it serves are saved and versioned through it
  // (routes/files.ts). Read once at daemon start; empty (the default) leaves every root Core's own. Lockstep with the CLI twin.
  "files.studio_socket",
  "progress.scan_roots",
  "ui.preview.refresh_interval_seconds",
  "ui.preview.max_pins",
  "ui.preview.default_lines",
  "ui.timezone",
  // The web UI pages and assets are off unless this is true (read at daemon start).
  "ui.enabled",
  // Studio's daily Press reminders; false stops the ones Studio registered. Read at every Studio start.
  "press.enabled",
  // The managed Studio's environment file: a door (a server hooks module) in front of it and the settings that go with it
  // (studio-environment.ts), read and checked at every Studio start; one that fails a check keeps Studio off with the reason.
  // Default unset: the local owner's Studio.
  "studio.environment_file",
  // TUI topology: whether a remote rig's seats may be read through this daemon (off by default).
  "ui.topology_remote_seats",
  // OPR.0.4.0.1 — global cap on simultaneously-live terminals (default 2).
  "ui.terminal.max_live_terminals",
  "recovery.auto_drive_provider_prompts",
  "recovery.provider_auth_env_allowlist",
  // V1 attempt-3 Phase 4 - Advisor / Operator rail icon V1 placeholders
  // per universal-shell.md L82–L84. SC-29 EXCEPTION declared in
  // dispatch ACK §4: allowlist-only edit; no migrations / new
  // endpoints / event types.
  "agents.advisor_session",
  // The default receiving agent: reads what a person answers when nothing else reads it (resolveDefaultReceiver), and the
  // agent a dead seat's recovery reaches. Unset means the kernel operator, when this host has that seat.
  "agents.operator_session",
  // Explicit operator override; unset means discover the registered human.
  "workspace.operator_seat_name",
  // V1 attempt-3 Phase 5 P5-3 — For You feed subscription toggles per
  // for-you-feed.md L144–L151. SC-29 EXCEPTION declared in Phase 5
  // dispatch ACK §5 (DRIFT P5-D2; same scope as Phase 4: allowlist-only;
  // no migrations / new endpoints / event types). action_required is
  // forced ON in the UI (cannot be toggled per L145); the key exists
  // for future operator override but is not surfaced as a toggle in V1.
  "feed.subscriptions.action_required",
  "feed.subscriptions.approvals",
  "feed.subscriptions.shipped",
  "feed.subscriptions.progress",
  "feed.subscriptions.audit_log",
  // plugin-primitive Phase 3a slice 3.5 — Codex feature flag.
  // When true (default), daemon ensures `codex_hooks = true` in
  // ~/.codex/config.toml on launch so plugin-shipped hooks fire on
  // Codex runtime. When false, operator is managing Codex config
  // independently — daemon does NOT mutate.
  "runtime.codex.hooks_enabled",
  // Opt-in pre-review window for a Codex seat's PermissionRequest hook.
  // 0/unset (default) = off, byte-identical to the pre-feature path. A
  // whole number of seconds, clamped to 0..120; the permission-answer
  // hook clamps again defensively since this value is also readable as
  // a seat env var outside the store's own validation.
  "runtime.codex.prereview_window_seconds",
  "runtime.readiness_timeout_seconds",
  // Slice 27 — Claude auto-compaction policy. SC-29 EXCEPTION #10:
  // Keys stay in lockstep with cli/src/config-store.ts VALID_KEYS.
  // Opt-in default-off; daemon ContextMonitor reads `enabled` +
  // `threshold_percent` to decide when to send pre-compact prep +
  // /compact. The daemon wraps `pre_compact_instruction` with usage
  // variables, passes `compact_instruction` as slash-command args for
  // the actual compaction phase, uses `message_inline` +
  // `message_file_path` for post-compaction restore guidance, then
  // wraps `post_restore_audit_instruction` as the read-depth nudge.
  "policies.claude_compaction.preparation_root",
  "policies.claude_compaction.enabled",
  "policies.claude_compaction.threshold_percent",
  "policies.claude_compaction.pre_compact_instruction",
  "policies.claude_compaction.compact_instruction",
  "policies.claude_compaction.message_inline",
  "policies.claude_compaction.message_file_path",
  "policies.claude_compaction.post_restore_audit_instruction",
  "policies.claude_compaction.post_restore_audit_mode",
  // #4839: opt-in (0 = off), minutes a new automatic preparation may wait while a person or the operator agent is
  // writing to the seat, counted from when it first became due.
  "policies.claude_compaction.live_conversation_max_delay_minutes",
  "policies.idle_gate_qitem.scan_interval_seconds",
  "policies.idle_gate_qitem.active_wake_interval_seconds",
  // B6 founder ruling — idle-gate auto-registration is NOT default-on. "off"
  // (default) registers no new jobs; "all" restores fleet-wide registration.
  // opt_in_sessions is a comma-separated list of canonical session names that
  // get a job while the mode is off. Existing registered jobs always survive
  // and keep being maintained regardless of either key.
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
  // OPR.0.4.6.02 S1 — the inner-tmux status-bar default applied to a
  // session at LAUNCH. ONE static boolean key (default off), lockstep
  // with cli/src/config-store.ts VALID_KEYS (the parity test pins both
  // twins). Consumed by NodeLauncher at session-create only; a flip is
  // future-launches-only and never retroactive (BR-1 never-retro).
  "terminal.status_bar",
  "terminal.tmux_server",
  // The managed ~/.tmux.conf block's history-limit; written by `rig setup` (CLI), twin of the CLI key.
  "terminal.history_limit",
  "terminal.fixed_geometry",
  "terminal.inherit_tmux_environment",
  // macOS window launcher app choice; CLI-read, twin of the CLI key (#5642).
  "terminal.macos_app",
  // Slice 15 (OPR.0.7.0.15) — compact command-output defaults; CLI-read, twin of the CLI key.
  "output.compact",
  "output.whoami_peers",
  "output.rebuild_recaps",
  // Slice 01 (OPR.0.7.0.1) — Codex and Claude usage windows in the provider view; daemon-read, twin of the CLI key.
  "provider.usage_windows",
  // The providers chosen at rig setup --providers; kernel boot counts only these. Twin of the CLI key.
  "provider.selected",
  // Service-backed archives, including packing, preview and durable-target admission; default off.
  "bundle.services_enabled",
  "usage.pi_cost_facts",
  "usage.pi_openrouter_charge",
  // A verified Claude Code or Codex send reports on input-box evidence; daemon-read, twin of the CLI key.
  "transport.verify_input_box",
  "transport.local_user_guard",
  // CLI daemon-client retries for transient reads and writes proven not delivered; twins of the CLI keys.
  "transport.retry_enabled",
  "transport.retry_base_ms",
  "transport.retry_cap_ms",
  "transport.retry_attempts",
  // Whether an ordinary send or work notice reaches a seat whose prompt holds a person's draft; daemon-read, twin of the CLI key.
  "transport.draft_delivery",
  // Slice 22 (OPR.0.7.2.22) — typed decisions (OpenRouter + Jev), off by default; read by the invoking
  // rig process, never by the daemon. Twin of the CLI keys.
  "decisions.enabled",
  "decisions.consumers",
  "decisions.template_dir",
  // rig acp serve's receiver when --to isn't given; read by the invoking rig process, never by the daemon. Twin of the CLI key.
  "acp.to",
  // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs (arch D3; closed-set,
  // arch-safe defaults BAKED in getDefaultValue, bounded validation in
  // KEY_CONSTRAINTS). CLI-settable twin: lockstep with cli/src/config-store.ts
  // VALID_KEYS (each side's exact-equality parity test pins its own list). A
  // flip is read at the next daily maintenance tick — never retroactive to an
  // in-flight sweep.
  "retention.enabled",
  "retention.recaps_keep",
  "retention.transitions_days",
  "retention.watchdog_days",
  "retention.usage_samples_days",
  // The history-only event types of `events` (queue-retention PRUNABLE_EVENT_TYPES) older than N days; 0 (default) keeps them.
  "retention.events_days",
  // Closed queue work (done, canceled, denied, handed-off): its content goes N days after it closed, then the row, keeping
  // only its id (queue-erasure). 0 (default) keeps them.
  "retention.closed_content_days",
  "retention.closed_metadata_days",
  // A completed send-log message's text goes N days after it was sent (queue-retention scrubAgedSendLogText); who, to whom,
  // when and the outcome stay. 90 by default; 0 keeps the text. Nothing goes in the first 14 days after it arrives.
  "retention.send_log_text_days",
  // Where queue erasure appends each erased id and action (JSON lines), for replaying after a restore; empty keeps none.
  "retention.erasure_ledger",
  "retention.watchdog_keep_per_job",
  // Slice 22 outcome 9 — stream retention: unreferenced items older than N days or beyond the newest N.
  "retention.stream_days",
  "retention.stream_max_items",
  // #4903: exec run events, removed this many days after the run's outcome; 0 keeps them.
  "retention.exec_run_events_days",
  "stream.intake",
  "retention.batch_size",
  // S04 (OPR.0.5.5.4) — pickup-receipt stall threshold; net-new key, OPENRIG_* only,
  // CLI-settable twin lockstep with cli/src/config-store.ts VALID_KEYS. Fresh-read per
  // derivation (a flip applies to the next projection read; never retroactive).
  "queue.pickup_stall_threshold_minutes",
  // S02 (OPR.0.5.5.2) — standing stuck sweep: cadence + the A1 unclaimed-obligation age.
  // Same lockstep contract as the pickup key.
  "queue.stuck_sweep_interval_seconds",
  "queue.stuck_sweep_unclaimed_age_minutes",
  "queue.stuck_sweep_max_rows_per_pass",
  // S01 (OPR.0.5.5.1) — wake-or-escalate ladder: retry cadence + cap, the F1
  // unconfirmed-confirmation window, and the F2 post-swap grace. Same lockstep contract.
  "queue.wake_retry_interval_seconds",
  "queue.wake_retry_cap",
  "queue.wake_unconfirmed_window_minutes",
  "queue.wake_swap_grace_seconds",
  // #811 — whether the operator rung posts agent-to-agent escalations to a person.
  // Under explicit-only, an ask that needs a person must be addressed to the person;
  // without a human registry, explicit-only posts everything, as always does.
  "queue.wake_human_rung",
] as const;

export type SettingsValidKey = typeof SETTINGS_VALID_KEYS[number];

const ENV_MAP: Record<SettingsValidKey, { primary: string; legacy?: string }> = {
  // Only the original runtime keys keep RIGGED_* aliases for upgrade
  // compatibility. New typed keys use OPENRIG_* only.
  "daemon.port": { primary: "OPENRIG_PORT", legacy: "RIGGED_PORT" },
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
  "ui.preview.default_lines": { primary: "OPENRIG_UI_PREVIEW_DEFAULT_LINES" },
  "ui.terminal.max_live_terminals": { primary: "OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS" },
  "recovery.auto_drive_provider_prompts": { primary: "OPENRIG_RECOVERY_AUTO_DRIVE_PROVIDER_PROMPTS" },
  "recovery.provider_auth_env_allowlist": { primary: "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST" },
  "agents.advisor_session": { primary: "OPENRIG_AGENTS_ADVISOR_SESSION" },
  "host.selected": { primary: "OPENRIG_HOST_SELECTED" },
  "host.name": { primary: "OPENRIG_HOST_NAME" },
  // OPR.0.4.6.WF5 FR-2 — new key, OPENRIG_* only.
  "workflow.exception_routing": { primary: "OPENRIG_WORKFLOW_EXCEPTION_ROUTING" },
  "agents.operator_session": { primary: "OPENRIG_AGENTS_OPERATOR_SESSION" },
  "workspace.operator_seat_name": { primary: "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME" },
  "feed.subscriptions.action_required": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_ACTION_REQUIRED" },
  "feed.subscriptions.approvals": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_APPROVALS" },
  "feed.subscriptions.shipped": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_SHIPPED" },
  "feed.subscriptions.progress": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_PROGRESS" },
  "feed.subscriptions.audit_log": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_AUDIT_LOG" },
  // plugin-primitive Phase 3a slice 3.5 — net-new key post-rename;
  // OPENRIG_X primary only per the post-rename 5-key boundary doctrine
  // (no RIGGED_X legacy on net-new keys).
  "runtime.codex.hooks_enabled": { primary: "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED" },
  "runtime.codex.prereview_window_seconds": { primary: "OPENRIG_RUNTIME_CODEX_PREREVIEW_WINDOW_SECONDS" },
  "runtime.readiness_timeout_seconds": { primary: "OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS" },
  // Slice 27 — Claude auto-compaction policy. Net-new keys; OPENRIG_X
  // primary only.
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
  "retention.events_days": { primary: "OPENRIG_RETENTION_EVENTS_DAYS" },
  "retention.closed_content_days": { primary: "OPENRIG_RETENTION_CLOSED_CONTENT_DAYS" },
  "retention.closed_metadata_days": { primary: "OPENRIG_RETENTION_CLOSED_METADATA_DAYS" },
  "retention.send_log_text_days": { primary: "OPENRIG_RETENTION_SEND_LOG_TEXT_DAYS" },
  "retention.erasure_ledger": { primary: "OPENRIG_RETENTION_ERASURE_LEDGER" },
  "retention.watchdog_keep_per_job": { primary: "OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB" },
  "retention.stream_days": { primary: "OPENRIG_RETENTION_STREAM_DAYS" },
  "retention.stream_max_items": { primary: "OPENRIG_RETENTION_STREAM_MAX_ITEMS" },
  "retention.exec_run_events_days": { primary: "OPENRIG_RETENTION_EXEC_RUN_EVENTS_DAYS" },
  "stream.intake": { primary: "OPENRIG_STREAM_INTAKE" },
  "retention.batch_size": { primary: "OPENRIG_RETENTION_BATCH_SIZE" },
  // S04 — net-new key; OPENRIG_* primary only.
  "queue.pickup_stall_threshold_minutes": { primary: "OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES" },
  "queue.stuck_sweep_interval_seconds": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS" },
  "queue.stuck_sweep_unclaimed_age_minutes": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES" },
  "queue.stuck_sweep_max_rows_per_pass": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_MAX_ROWS_PER_PASS" },
  "queue.wake_retry_interval_seconds": { primary: "OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS" },
  "queue.wake_retry_cap": { primary: "OPENRIG_QUEUE_WAKE_RETRY_CAP" },
  "queue.wake_unconfirmed_window_minutes": { primary: "OPENRIG_QUEUE_WAKE_UNCONFIRMED_WINDOW_MINUTES" },
  "queue.wake_human_rung": { primary: "OPENRIG_QUEUE_WAKE_HUMAN_RUNG" },
  "queue.wake_swap_grace_seconds": { primary: "OPENRIG_QUEUE_WAKE_SWAP_GRACE_SECONDS" },
};

const KEY_TO_PATH: Record<SettingsValidKey, string[]> = {
  "daemon.port": ["daemon", "port"],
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
  "ui.preview.default_lines": ["ui", "preview", "defaultLines"],
  "ui.terminal.max_live_terminals": ["ui", "terminal", "maxLiveTerminals"],
  "recovery.auto_drive_provider_prompts": ["recovery", "autoDriveProviderPrompts"],
  "recovery.provider_auth_env_allowlist": ["recovery", "providerAuthEnvAllowlist"],
  "agents.advisor_session": ["agents", "advisorSession"],
  "host.selected": ["host", "selected"],
  "host.name": ["host", "name"],
  "workflow.exception_routing": ["workflow", "exceptionRouting"],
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
  "retention.events_days": ["retention", "eventsDays"],
  "retention.closed_content_days": ["retention", "closedContentDays"],
  "retention.closed_metadata_days": ["retention", "closedMetadataDays"],
  "retention.send_log_text_days": ["retention", "sendLogTextDays"],
  "retention.erasure_ledger": ["retention", "erasureLedger"],
  "retention.watchdog_keep_per_job": ["retention", "watchdogKeepPerJob"],
  "retention.stream_days": ["retention", "streamDays"],
  "retention.stream_max_items": ["retention", "streamMaxItems"],
  "retention.exec_run_events_days": ["retention", "execRunEventsDays"],
  "stream.intake": ["stream", "intake"],
  "retention.batch_size": ["retention", "batchSize"],
  "queue.pickup_stall_threshold_minutes": ["queue", "pickupStallThresholdMinutes"],
  "queue.stuck_sweep_interval_seconds": ["queue", "stuckSweepIntervalSeconds"],
  "queue.stuck_sweep_unclaimed_age_minutes": ["queue", "stuckSweepUnclaimedAgeMinutes"],
  "queue.stuck_sweep_max_rows_per_pass": ["queue", "stuckSweepMaxRowsPerPass"],
  "queue.wake_retry_interval_seconds": ["queue", "wakeRetryIntervalSeconds"],
  "queue.wake_retry_cap": ["queue", "wakeRetryCap"],
  "queue.wake_unconfirmed_window_minutes": ["queue", "wakeUnconfirmedWindowMinutes"],
  "queue.wake_human_rung": ["queue", "wakeHumanRung"],
  "queue.wake_swap_grace_seconds": ["queue", "wakeSwapGraceSeconds"],
};

export type SettingSource = "env" | "file" | "default";

export interface ResolvedSetting {
  value: string | number | boolean;
  source: SettingSource;
  defaultValue: string | number | boolean;
}

export function isSettingsValidKey(key: string): key is SettingsValidKey {
  return (SETTINGS_VALID_KEYS as readonly string[]).includes(key);
}

/**
 * The keys that define what this daemon may reach, and so are worth recording when a caller changes
 * them over HTTP.
 *
 * `files.allowlist` is the allowlist the /api/files routes enforce (domain/files/path-safety.ts) and
 * `progress.scan_roots` is the tree the progress scan walks. Both are ordinary settings: the Settings
 * page saves and resets them through `POST`/`DELETE /api/config/:key`, and that stays. What a reader
 * of the event stream could not see before is that they changed at all, so a change is published as
 * `settings.changed`. Recording it is the point; refusing it would take away a path people use.
 */
export const BOUNDARY_SETTING_KEYS: readonly SettingsValidKey[] = ["files.allowlist", "progress.scan_roots"];

export function isBoundarySettingKey(key: string): boolean {
  return (BOUNDARY_SETTING_KEYS as readonly string[]).includes(key);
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

// ── OPR.0.4.4.15 (guard G15-P1 fold, arch-endorsed) ─────────────────────────
// ONE registered dynamic key CLASS — NOT a general dynamic-key mechanism:
// `feed.subscriptions.<hostId>.enabled` (boolean; the v1 per-host key set is
// CLOSED to {enabled}). The closed-set discipline applies to the store's key
// GRAMMAR: only this pattern is accepted beyond SETTINGS_VALID_KEYS; every
// other unknown key keeps the existing reject-loud behavior byte-for-byte.
// The fixed prefix/suffix delimit the literal host id, including dots.
// RESERVED segments (the flat toggle tails + 'enabled') never parse
// as host ids, so the flat keys and the dynamic class cannot collide.
// No env-var mapping for the dynamic class in v1 — file/API only.
// Twin: packages/cli/src/config-store.ts carries the same class (parity test
// pins them — the host-registry twin discipline).
const FEED_HOST_KEY_RE = /^feed\.subscriptions\.([A-Za-z0-9_.-]+)\.enabled$/;
// Reserved in BOTH spellings: the key-level snake_case toggle tails AND the
// camelCase FILE-level leaf names (KEY_TO_PATH maps audit_log→auditLog etc.),
// so no host id can ever shadow a flat toggle at either layer.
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

const ALLOWED_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/;
/**
 * The daemon's two allowlists (twin of the CLI store's): comma lists in browser-boundary.ts's own format. Its parsers drop an entry
 * they can't use (a host with a port, an origin with a path), so a saved value names that entry instead. "" clears the list.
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
 * What a saved daemon.allowed_origins value holds that the browser boundary will ignore (twin of the CLI store's). The boundary
 * reads an http(s) entry as written (scheme://host[:port], an optional trailing slash), not as URL parsing repairs it, so an entry
 * such as "https:///me.ts.net" saves but never matches. Said at save, never refused or rewritten: it's a likely typo, not a
 * reason to stop the save, since the list's other entries still apply and OPENRIG_ALLOWED_ORIGINS can replace the setting.
 */
export function ignoredOriginEntries(raw: string): string[] {
  return raw.split(",").map((item) => item.trim())
    .filter((item) => /^https?:\/\//i.test(item) && !/^https?:\/\/[^/?#]+\/?$/i.test(item))
    .map((item) => `daemon.allowed_origins entry "${item}" is saved, but the browser origin check ignores it: write an origin as scheme://host[:port], e.g. https://me.ts.net`);
}

function readEnv(primary: string, legacy?: string): string | undefined {
  const p = process.env[primary];
  if (p !== undefined && p !== "") return p;
  if (legacy) {
    const l = process.env[legacy];
    if (l !== undefined && l !== "") return l;
  }
  return undefined;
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

function deriveWorkspaceDefault(key: SettingsValidKey, workspaceRoot: string): string {
  switch (key) {
    case "workspace.slices_root":      return path.join(workspaceRoot, "missions");
    case "workspace.steering_path":    return path.join(workspaceRoot, "STEERING.md");
    case "workspace.specs_root":       return path.join(workspaceRoot, "specs");
    case "workspace.projects_root":    return path.join(workspaceRoot, "projects");
    case "workspace.catalog_path":     return path.join(workspaceRoot, "workspace.yaml");
    case "files.allowlist":            return `workspace:${workspaceRoot}`;
    case "progress.scan_roots":        return `workspace:${workspaceRoot}`;
    default: return "";
  }
}

function deriveLegacyWorkspaceDefault(key: SettingsValidKey, workspaceRoot: string): string | null {
  switch (key) {
    case "workspace.slices_root": return path.join(workspaceRoot, "slices");
    case "workspace.steering_path": return path.join(workspaceRoot, "steering", "STEERING.md");
    default: return null;
  }
}

// The same migration predicate as the CLI's config store: a file value that names the derived legacy default (on Windows,
// by normalized path or the same real file) is the default, not an override. Distinct values stay overrides.
function matchesLegacyWorkspaceDefault(value: unknown, expected: string): boolean {
  if (value === expected) return true;
  if (process.platform !== "win32" || typeof value !== "string") return false;
  if (path.normalize(value) === path.normalize(expected)) return true;
  try { return realpathSync.native(value) === realpathSync.native(expected); }
  catch { return false; }
}

const WORKSPACE_DERIVED_KEYS: ReadonlySet<SettingsValidKey> = new Set([
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  "files.allowlist",
  "progress.scan_roots",
]);

const DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Are About To Compact\" protocol. Create or update the mental-model restore map before compaction. If you are in the middle of a tiny atomic step, finish that step first; otherwise this preparation is the next priority.";

const DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION = "";

const DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Just Compacted\" protocol.";

export const DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"Required Read-Depth Audit\" protocol.";

const DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_RELATIVE_PATH = path.join(
  "compaction",
  "post-compact-extra.md",
);

export const DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_CONTENT = `# OpenRig Post-Compact Extra Instructions

No mission-specific extra restore instructions are configured yet.

Add additional file paths, reading lists, or mission-specific restore notes here
when this session needs more context than the canonical claude-compaction-restore
skill provides.
`;

export function defaultClaudeCompactionExtraInstructionFilePath(openrigHome = path.dirname(DEFAULT_CONFIG_PATH)): string {
  return path.join(openrigHome, DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_RELATIVE_PATH);
}

export function ensureDefaultClaudeCompactionFiles(openrigHome = path.dirname(DEFAULT_CONFIG_PATH)): string {
  const filePath = defaultClaudeCompactionExtraInstructionFilePath(openrigHome);
  if (!existsSync(filePath)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_CONTENT, "utf-8");
  }
  return filePath;
}

function getDefaultValue(key: SettingsValidKey, workspaceRoot: string): string | number | boolean {
  if (WORKSPACE_DERIVED_KEYS.has(key)) {
    return deriveWorkspaceDefault(key, workspaceRoot);
  }
  switch (key) {
    case "daemon.port": return 7433;
    case "daemon.host": return "127.0.0.1";
    case "daemon.db_conflict": return "warn";
    case "daemon.seat_poll_interval_ms": return 1000;
    case "daemon.identity_poll_interval_ms": return 5000;
    case "daemon.start_readiness_wait_seconds": return 180;
    case QUEUE_WAIT_MAX_SECONDS_KEY: return DEFAULT_QUEUE_WAIT_MAX_SECONDS;
    case "daemon.allowed_hosts": return "";
    case "daemon.allowed_origins": return "";
    // The recorder's own defaults (SLOW_OPERATION_ROTATION_BYTES / _COUNT); slow-op-retention-settings.test.ts pins them equal.
    case "daemon.slow_operations_max_bytes": return 1048576;
    case "daemon.slow_operations_backups": return 3;
    case "db.path": return path.join(path.dirname(DEFAULT_CONFIG_PATH), "openrig.sqlite");
    case "transcripts.enabled": return true;
    case "transcripts.path": return path.join(path.dirname(DEFAULT_CONFIG_PATH), "transcripts");
    // V1 pre-release CLI/daemon Item 1 — capture-pane rotation defaults.
    case "transcripts.lines": return 1000;
    case "transcripts.poll_interval_seconds": return 2;
    case "workspace.operator_seat_name": return ""; // unset: discover a registered human, never invent a kernel seat
    // OPR.0.4.6.MH1 FR-1 — "local" ≡ no remote selection (LOCAL_HOST_ID);
    // the FR-2 zero-regression posture by construction.
    case "host.selected": return "local";
    // OPR.0.4.6.MH1 FR-4 — the own-host display-name default (PRD-named).
    case "host.name": return "localhost";
    case "workspace.root": return DEFAULT_WORKSPACE_ROOT;
    // OPR.0.5.3.6 D1 — derived under $OPENRIG_HOME, never a shared-docs literal.
    case "topology.root": return DEFAULT_TOPOLOGY_ROOT;
    case "context.root": return DEFAULT_CONTEXT_ROOT;
    case "context.system_world": return "default";
    case "specs.builtins_visible": return true;
    case "skills.root": return DEFAULT_SKILLS_ROOT;
    case "skills.router_line.enabled": return false;
    case "skills.core_leave_out": return "";
    case "onboarding.default_pack.enabled": return true;
    case "launch.non_interruptive": return false;
    case "launch.codex_login_shell": return false;
    case "launch.claude_sideload": return true;
    case "health.context_pressure.warning_percent": return 95;
    case "health.context_pressure.critical_percent": return 99;
    case "files.studio_socket": return ""; // unset: no Studio Files service; every root is Core's own
    // Preview Terminal v0 (PL-018) defaults — match cli/src/config-store.ts.
    case "ui.preview.refresh_interval_seconds": return 3;
    case "ui.preview.max_pins": return 4;
    case "ui.preview.default_lines": return 50;
    case "ui.timezone": return "America/Los_Angeles";
    case "ui.enabled": return true;
    case "press.enabled": return true;
    case "studio.environment_file": return "";
    case "ui.topology_remote_seats": return false;
    case "recovery.auto_drive_provider_prompts": return false;
    case "recovery.provider_auth_env_allowlist": return "";
    // V1 Phase 4 — Advisor default per universal-shell.md L83;
    // Operator default empty per L84 ("not configured").
    case "agents.advisor_session": return "advisor-lead@kernel";
    case "agents.operator_session": return "";
    // V1 Phase 5 P5-3 — For You feed subscription defaults per
    // for-you-feed.md L144–L151. action_required is forced ON in the UI
    // (cannot be disabled per L145 — load-bearing human-gate items);
    // approvals/shipped/progress default ON; audit_log default OFF
    // (verbose; opt-in for triage runs).
    case "feed.subscriptions.action_required": return true;
    case "feed.subscriptions.approvals": return true;
    case "feed.subscriptions.shipped": return true;
    case "feed.subscriptions.progress": return true;
    case "feed.subscriptions.audit_log": return false;
    // plugin-primitive Phase 3a slice 3.5 — Codex feature flag default ON.
    // Daemon ensures `codex_hooks = true` in ~/.codex/config.toml on
    // launch unless operator explicitly sets to false.
    case "runtime.codex.hooks_enabled": return true;
    case "runtime.codex.prereview_window_seconds": return 0;
    case "runtime.readiness_timeout_seconds": return 30;
    // Slice 27 — Claude auto-compaction policy defaults. Opt-in
    // default-off; threshold 80% per spec. Pre/post defaults point at
    // the canonical restore skill; compact_instruction is intentionally
    // blank because Claude's native compact summary is less reliable
    // than the explicit pre-compact and post-compact user-channel flow.
    case "policies.claude_compaction.preparation_root": return "";
    case "policies.claude_compaction.enabled": return false;
    case "policies.claude_compaction.threshold_percent": return 80;
    case "policies.claude_compaction.pre_compact_instruction": return DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION;
    case "policies.claude_compaction.compact_instruction": return DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION;
    case "policies.claude_compaction.message_inline": return DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION;
    case "policies.claude_compaction.message_file_path": return defaultClaudeCompactionExtraInstructionFilePath();
    case "policies.claude_compaction.post_restore_audit_instruction": return DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION;
    case "policies.claude_compaction.post_restore_audit_mode": return "separate";
    case "policies.claude_compaction.live_conversation_max_delay_minutes": return 0;
    case "policies.idle_gate_qitem.scan_interval_seconds": return 60;
    case "policies.idle_gate_qitem.active_wake_interval_seconds": return 900;
    // B6 — NOT default-on by founder ruling; "all" is the explicit fleet opt-in.
    case "policies.idle_gate_qitem.auto_register": return "off";
    case "policies.idle_gate_qitem.opt_in_sessions": return "";
    case "policies.seat_scale.enabled": return false;
    case "policies.seat_scale.observe": return true;
    case "policies.seat_scale.idle_threshold_minutes": return 240;
    case "policies.seat_scale.max_reaps_per_24h": return 12;
    case "policies.seat_scale.on_demand_quiet_seconds": return 120;
    case "policies.seat_scale.protected_rigs": return '["coordination"]';
    case "policies.seat_scale.opt_in_rigs": return "[]";
    case "snapshots.periodic.enabled": return true;
    case "snapshots.periodic.interval_seconds": return 300;
    case "snapshots.periodic.retention_keep": return 10;
    // OPR.0.4.6.02 S1 — inner-tmux status bar OFF at launch by default
    // (herdr's pane label already carries identity; the inner tmux status
    // is redundant chrome). Operator flip is future-launches-only.
    case "terminal.status_bar": return false;
    case "terminal.tmux_server": return "inherit";
    case "terminal.history_limit": return 10000;
    case "terminal.fixed_geometry": return false;
    case "terminal.inherit_tmux_environment": return false;
    case "terminal.macos_app": return "";
    case "output.compact": return false;
    case "output.whoami_peers": return 8;
    case "output.rebuild_recaps": return 3;
    case "provider.usage_windows": return false;
    case "provider.selected": return "";
    case "bundle.services_enabled": return false;
    // Slice 02 — Pi cost facts from persisted entries; off until the switch is on.
    case "usage.pi_cost_facts": return false;
    case "usage.pi_openrouter_charge": return false;
    // Input-box evidence for verified Claude Code and Codex sends; off until the switch is on.
    case "transport.local_user_guard": return false;
    case "transport.retry_enabled": return true;
    case "transport.retry_base_ms": return 1_000;
    case "transport.retry_cap_ms": return 30_000;
    case "transport.retry_attempts": return 6;
    case "transport.verify_input_box": return false;
    // Ordinary sends reach a seat with a draft at its prompt unless the setting says refuse.
    case "transport.draft_delivery": return "deliver";
    // Slice 22 — typed decisions off, no consumers, shipped templates only.
    case "decisions.enabled": return false;
    case "decisions.consumers": return "";
    case "decisions.template_dir": return "";
    case "acp.to": return "";
    // OPR.0.4.6.FS-1 W2 — retention defaults (arch D3 safe values: archive
    // terminal+aged transitions >30d; prune watchdog_history >14d keep-50/job;
    // 500 rows/qitems per bounded batch; enabled by default).
    case "retention.enabled": return true;
    case "retention.recaps_keep": return 0;
    case "retention.transitions_days": return 30;
    case "retention.watchdog_days": return 14;
    case "retention.usage_samples_days": return 14;
    case "retention.events_days": return 0; // 0 = keep; pruning is opt-in
    case "retention.closed_content_days": return 0; // 0 = keep; closed-work erasure is opt-in
    case "retention.closed_metadata_days": return 0;
    case "retention.send_log_text_days": return 90; // 0 = keep the text
    case "retention.erasure_ledger": return ""; // empty = keep no ledger
    case "retention.watchdog_keep_per_job": return 50;
    case "retention.stream_days": return 30;
    case "retention.stream_max_items": return 20000;
    case "retention.exec_run_events_days": return 30; // 0 = keep
    case "stream.intake": return "queue.worker";
    case "retention.batch_size": return 500;
    case "queue.pickup_stall_threshold_minutes": return 3;
    case "queue.stuck_sweep_interval_seconds": return 300;
    case "queue.stuck_sweep_unclaimed_age_minutes": return 60;
    case "queue.stuck_sweep_max_rows_per_pass": return 200;
    case "queue.wake_retry_interval_seconds": return 300;
    case "queue.wake_retry_cap": return 3;
    case "queue.wake_unconfirmed_window_minutes": return 30;
    case "queue.wake_swap_grace_seconds": return 180;
    case "queue.wake_human_rung": return "always";
    default: return "";
  }
}

function coerceValue(key: SettingsValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const def = getDefaultValue(key, workspaceRoot);
  if (typeof def === "number") {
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
  if (typeof def === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw new Error(`Invalid value for ${key}: expected true/false, got "${raw}"`);
  }
  return raw;
}

// Slice 27 — strict per-key constraint validators applied AFTER coerceValue
// in `set()`. Lockstep with cli/src/config-store.ts KEY_CONSTRAINTS so the
// daemon's HTTP write surface (/api/config POST) rejects the same input
// the CLI rejects.
/** What a validator can say about the values it accepts, kept on the validator itself so it cannot drift from it. */
interface ConstraintMeta { choices?: readonly string[]; format?: string }
type KeyConstraint = ((raw: string, coerced: string | number | boolean) => void) & { meta?: ConstraintMeta };
function described(meta: ConstraintMeta, check: (raw: string, coerced: string | number | boolean) => void): KeyConstraint {
  return Object.assign(check, { meta });
}
/** A closed list of accepted strings: the list is both what is enforced and what the browser view reports. */
function choiceConstraint(choices: readonly string[], message: (raw: string) => string, trim = false): KeyConstraint {
  return described({ choices }, (raw) => {
    if (!choices.includes(trim ? (raw ?? "").trim() : raw)) throw new Error(message(raw));
  });
}
const PROVIDER_SELECTED_CHOICES: readonly string[] = ["", "claude", "codex", "claude,codex", "codex,claude"];
const MACOS_APP_CHOICES: readonly string[] = ["", "ghostty", "terminal", "iterm2"];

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

function seatScaleRigListConstraint(raw: string): void {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === "string" && item.trim().length > 0)) {
    throw new TypeError("Expected a JSON array of nonempty rig names");
  }
}

const KEY_CONSTRAINTS: Partial<Record<SettingsValidKey, KeyConstraint>> = {
  "studio.environment_file": (raw) => {
    // The managed Studio's environment file: an absolute path, or "" for none (the ordinary local Studio).
    if (raw.trim() && !path.isAbsolute(raw.trim())) throw new Error(`Invalid value for studio.environment_file: an absolute path, or "" for none, got "${raw}"`);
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
  "policies.seat_scale.idle_threshold_minutes": (raw, value) => {
    positiveIntegerConstraint("policies.seat_scale.idle_threshold_minutes")(raw, value);
    if (typeof value !== "number" || value < 60 || value > 525600) throw new RangeError("Seat idle threshold must be 60..525600 whole minutes");
  },
  "policies.seat_scale.max_reaps_per_24h": (raw, value) => {
    // #3836 review: both writers must reject what the zod reader rejects (>10000), else a
    // bad write turns every read into a failed pass and the reaper terminates itself.
    positiveIntegerConstraint("policies.seat_scale.max_reaps_per_24h")(raw, value);
    if (typeof value !== "number" || value > 10000) throw new RangeError("Seat reap cap must be 1..10000 reaps per 24h");
  },
  "policies.seat_scale.on_demand_quiet_seconds": (raw, value) => {
    // An on-demand seat sleeps this long after its work is done: at least 30 seconds, at most a day.
    positiveIntegerConstraint("policies.seat_scale.on_demand_quiet_seconds")(raw, value);
    if (typeof value !== "number" || value < 30 || value > 86400) throw new RangeError("On-demand quiet window must be 30..86400 whole seconds");
  },
  // Range is clamped in coerceValue, not rejected here - this only guards the file-read path
  // (a hand-edited config.json) against a value of the wrong shape entirely.
  "runtime.codex.prereview_window_seconds": (_raw, value) => {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new Error("Codex pre-review window must be a whole number of seconds");
    }
  },
  "policies.seat_scale.protected_rigs": seatScaleRigListConstraint,
  "policies.seat_scale.opt_in_rigs": seatScaleRigListConstraint,
  "terminal.tmux_server": choiceConstraint(["inherit", "isolated"],
    (raw) => `Invalid value for terminal.tmux_server: must be "inherit" or "isolated", got "${raw}"`),
  // Check the typed value: a hand-edited ["iterm2"] stringifies to a valid raw.
  "terminal.macos_app": described({ choices: MACOS_APP_CHOICES }, (raw, value) => {
    if (typeof value !== "string" || !MACOS_APP_CHOICES.includes(value)) {
      throw new Error(`Invalid value for terminal.macos_app: must be "", "ghostty", "terminal", or "iterm2", got "${raw}"`);
    }
  }),
  // #4166 review: the daemon must reject what the CLI's retryInteger rejects, so both
  // writers stay in lockstep (same bounds, same style as the seat_scale entries above).
  "transport.retry_enabled": (_raw, value) => {
    if (value !== true && value !== false && value !== "true" && value !== "false") {
      throw new Error("Expected a boolean for transport.retry_enabled.");
    }
  },
  "transport.retry_base_ms": (raw, value) => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 120000) {
      throw new Error("Expected an integer between 1 and 120000 for transport.retry_base_ms.");
    }
  },
  "transport.retry_cap_ms": (raw, value) => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 120000) {
      throw new Error("Expected an integer between 1 and 120000 for transport.retry_cap_ms.");
    }
  },
  "transport.retry_attempts": (raw, value) => {
    if (!/^\d+$/.test((raw ?? "").trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 20) {
      throw new Error("Expected an integer between 1 and 20 for transport.retry_attempts.");
    }
  },
  "daemon.db_conflict": choiceConstraint(["warn", "stop"], () => "daemon.db_conflict must be warn or stop"),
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
  "transport.draft_delivery": choiceConstraint(["refuse", "deliver"],
    (raw) => `Invalid value for transport.draft_delivery: must be "refuse" or "deliver", got "${raw}"`),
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
  "runtime.readiness_timeout_seconds": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1 || coerced > 600) {
      throw new Error(`Invalid value for runtime.readiness_timeout_seconds: must be an integer in [1, 600], got "${raw}"`);
    }
  },
  "terminal.history_limit": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isSafeInteger(coerced) || coerced < 2000 || coerced > 1_000_000) {
      throw new Error(`Invalid value for terminal.history_limit: must be an integer in [2000, 1000000], got "${raw}"`);
    }
  },
  // Constraint gap fix — lockstep with cli/src/config-store.ts KEY_CONSTRAINTS.
  // daemon.port had no entry, so `rig config set daemon.port 99999` stored
  // 99999 and the next daemon start died with a raw ERR_SOCKET_BAD_PORT
  // from serve(). The check range-validates the value the runtime actually
  // consumes — the same parseInt the boot path runs on OPENRIG_PORT
  // (startServer) — rather than the raw input format, so everything that
  // resolves today keeps resolving: 7433abc, 7433.5 and +7433 resolve to
  // 7433, 1e4 to 1, 0x1D11 to 0, and a quoted in-range port in config.json
  // ("7434") stays "7434". Only ports that cannot be bound are refused.
  // 0 stays legal: checkPort treats port <= 0 as "always available" and the
  // repo's own preflight tests write daemon.port = 0 on purpose. The
  // ui.preview.* keys are deliberately unconstrained: their consumers
  // floor/clamp out-of-range values today (refresh 0 disables polling on
  // purpose; max_pins floors to 1; the daemon preview route falls back to
  // 50 lines), so tightening them here would refuse input that works.
  "daemon.port": (raw, coerced) => {
    const port = parseInt(String(coerced), 10);
    if (Number.isNaN(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid value for daemon.port: must be an integer in [0, 65535], got "${raw}"`);
    }
  },
  "ui.timezone": described({ format: "iana-timezone" }, (_raw, value) => {
    try {
      if (typeof value !== "string" || !value || /^[+-]/.test(value)) throw new Error();
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch { throw new Error("Invalid ui.timezone: use an IANA timezone such as America/Los_Angeles or Europe/London"); }
  }),
  "health.context_pressure.warning_percent": percentageConstraint("health.context_pressure.warning_percent"),
  "health.context_pressure.critical_percent": percentageConstraint("health.context_pressure.critical_percent"),
  "policies.idle_gate_qitem.scan_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.scan_interval_seconds"),
  "policies.idle_gate_qitem.active_wake_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.active_wake_interval_seconds"),
  "policies.claude_compaction.post_restore_audit_mode": described({ choices: ["separate", "with_restore"] }, (raw, value) => {
    if (typeof value !== "string" || (value !== "separate" && value !== "with_restore")) {
      throw new Error(`Invalid value for policies.claude_compaction.post_restore_audit_mode: must be "separate" or "with_restore", got "${raw}"`);
    }
  }),
  "policies.idle_gate_qitem.auto_register": choiceConstraint(["off", "all"],
    (raw) => `Invalid value for policies.idle_gate_qitem.auto_register: must be "off" or "all", got "${raw}"`, true),
  // Policy threshold: integer in [1, 100]. Documented contract from
  // slice 27 README. parseInt's permissive coercion ("80abc" → 80;
  // "80.5" → 80) is not safe for a key the daemon's compaction trigger
  // reads at every poll tick; runtime validator rejects what the
  // contract forbids per banked feedback_static_gates_mirror_runtime_validators.
  // Checks the typed value too: a config.json array would otherwise pass as its String() form.
  "provider.selected": described({ choices: PROVIDER_SELECTED_CHOICES }, (_raw, value) => {
    if (typeof value !== "string" || !PROVIDER_SELECTED_CHOICES.includes(value)) {
      throw new Error("Invalid provider.selected: use claude, codex, claude,codex, or an empty string for no recorded choice");
    }
  }),
  "policies.claude_compaction.preparation_root": described({ format: "absolute-path-or-empty" }, (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid policies.claude_compaction.preparation_root: use an absolute path or an empty string for the default");
    }
  }),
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
  // OPR.0.4.6.FS-1 W2 — retention numeric bounds (arch D3). Lockstep with the
  // cli/src/config-store.ts KEY_CONSTRAINTS twin so the daemon HTTP write
  // surface rejects exactly what the CLI rejects. `retention.enabled` is a
  // boolean (coerceValue enforces true/false) — no constraint entry needed.
  // Slice 15 P5 — the whoami peer bound; lockstep with the CLI twin.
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
  "retention.usage_samples_days": (raw, coerced) => {
    if (!/^-?\d+$/.test((raw ?? "").trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.usage_samples_days: must be an integer >= 1, got "${raw}"`);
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
  "retention.erasure_ledger": described({ format: "absolute-path-or-empty" }, (raw) => {
    const value = (raw ?? "").trim();
    if (value !== "" && !value.startsWith("/")) {
      throw new Error(`Invalid value for retention.erasure_ledger: must be empty or an absolute file path, got "${raw}"`);
    }
  }),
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
  "stream.intake": described({ format: "queue.worker, off, or member@rig" }, (raw) => {
    const val = (raw ?? "").trim();
    if (val !== "off" && val !== "queue.worker" && !/^[a-zA-Z0-9\-_.]+@[a-zA-Z0-9\-_.]+$/.test(val)) {
      throw new Error(`Invalid value for stream.intake: must be "queue.worker", a canonical session (<seat>@<rig>), or "off", got "${raw}"`);
    }
  }),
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
  "queue.wake_human_rung": choiceConstraint(["always", "explicit-only"],
    (raw) => `Invalid value for queue.wake_human_rung: must be "always" or "explicit-only", got "${raw}"`),
  "decisions.template_dir": described({ format: "absolute-path-or-empty" }, (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid decisions.template_dir: use an absolute path, or an empty string for the shipped templates only");
    }
  }),
  "files.studio_socket": described({ format: "absolute-path-or-empty" }, (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value.includes("\0")))) {
      throw new Error("Invalid files.studio_socket: use the absolute path of the Studio Files service's socket, or an empty string for none");
    }
  }),
  // rig acp serve's receiver when --to isn't given: a team seat, member@rig, or empty for none.
  "acp.to": described({ format: "member@rig-or-empty" }, (_raw, value) => {
    if (typeof value !== "string" || (value !== "" && !/^[^@\s]+@[^@\s]+$/.test(value))) {
      throw new Error("Invalid acp.to: use the seat that receives your ACP tasks as member@rig, or an empty string for none");
    }
  }),
};

function validateKeyConstraints(key: SettingsValidKey, raw: string, coerced: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (check) check(raw, coerced);
}

// Slice 27 BLOCKING-FIX-2 — shared coerce + validate. Used by set()
// (daemon write path), resolveOne env-source branch, and via
// validateTypedFileValue by the resolveOne file-source branch. Lockstep
// with cli/src/config-store.ts so every input layer applies the same
// contract per banked feedback_audit_every_layer_function_and_module_constants.
function coerceAndValidate(key: SettingsValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const coerced = coerceValue(key, raw, workspaceRoot);
  validateKeyConstraints(key, raw, coerced);
  return coerced;
}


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

function validateTypedFileValue(key: SettingsValidKey, value: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (!check) return;
  const raw = typeof value === "string" ? value : String(value);
  check(raw, value);
}

/** What the browser view reports about a key's values, read from the rules that govern it. */
export interface SettingKeyDescription {
  /** Whether POST and DELETE /api/config/:key accept this key. */
  writeRoute: boolean;
  type?: "boolean" | "integer" | "string" | "enum";
  choices?: string[];
  range?: { min?: number; max?: number };
  format?: string;
}

const ACCEPTED_INTEGER_LIMIT = Number.MAX_SAFE_INTEGER;

/** The interval of whole numbers a key's validator accepts, found by asking the validator itself; a side it does not bound is left out. */
function acceptedIntegerRange(key: SettingsValidKey, start: number): { min?: number; max?: number } | undefined {
  const check = KEY_CONSTRAINTS[key];
  if (!check) return undefined;
  const accepts = (n: number): boolean => {
    try { check(String(n), n); return true; } catch { return false; }
  };
  if (!accepts(start)) return undefined;
  const range: { min?: number; max?: number } = {};
  if (!accepts(ACCEPTED_INTEGER_LIMIT)) {
    let lo = start, hi = ACCEPTED_INTEGER_LIMIT;
    while (hi - lo > 1) { const mid = Math.floor(lo + (hi - lo) / 2); if (accepts(mid)) lo = mid; else hi = mid; }
    range.max = lo;
  }
  if (!accepts(-ACCEPTED_INTEGER_LIMIT)) {
    let lo = -ACCEPTED_INTEGER_LIMIT, hi = start;
    while (hi - lo > 1) { const mid = Math.floor(lo + (hi - lo) / 2); if (accepts(mid)) hi = mid; else lo = mid; }
    range.min = hi;
  }
  return range.min === undefined && range.max === undefined ? undefined : range;
}

/** Derived from coerceValue (the type), KEY_CONSTRAINTS (choices, format, range) and the key grammar (write route); no second list. */
export function describeSettingKey(key: string): SettingKeyDescription {
  if (parseFeedHostSubscriptionKey(key)) return { writeRoute: true, type: "boolean" };
  if (!isSettingsValidKey(key)) return { writeRoute: false };
  const fallback = getDefaultValue(key, "");
  const meta = KEY_CONSTRAINTS[key]?.meta;
  const out: SettingKeyDescription = { writeRoute: true };
  if (typeof fallback === "boolean") out.type = "boolean";
  else if (typeof fallback === "number") {
    out.type = "integer";
    const range = acceptedIntegerRange(key, fallback);
    if (range) out.range = range;
  } else out.type = meta?.choices ? "enum" : "string";
  if (meta?.choices) out.choices = [...meta.choices];
  if (meta?.format) out.format = meta.format;
  return out;
}

/**
 * Slice 27 — projected Claude auto-compaction policy. ContextMonitor
 * consumes this snapshot per-poll; the PreCompact hook reads the same
 * shape via direct config.json read (without depending on the daemon).
 */
export type PostRestoreAuditMode = "separate" | "with_restore";

export interface ClaudeCompactionPolicy {
  /** Empty or absent keeps workspace-first preparation; read for each new attempt. */
  preparationRoot?: string;
  enabled: boolean;
  thresholdPercent: number;
  preCompactInstruction: string;
  compactInstruction: string;
  messageInline: string;
  messageFilePath: string;
  postRestoreAuditInstruction: string;
  /** Snapshotted for each new attempt. Older policy consumers retain the separate audit. */
  postRestoreAuditMode?: PostRestoreAuditMode;
  /** #4839: 0 (the default) is off. Optional so a policy built before the key reads as off. */
  liveConversationMaxDelayMinutes?: number;
}

export interface ContextPressurePolicy {
  warningPercent: number;
  criticalPercent: number;
}

export interface ResolvedConfig {
  skillsRoot: string;
  contextRoot: string;
  systemWorld: string;
  topologyRoot: string;
  workspaceRoot: string;
  workspaceSlicesRoot: string;
  workspaceSteeringPath: string;
  workspaceSpecsRoot: string;
  workspaceProjectsRoot: string;
  workspaceCatalogPath: string;
  // Explicit operator selection; empty leaves identity discovery to the consumer.
  workspaceOperatorSeatName: string;
  filesAllowlistRaw: string;
  progressScanRootsRaw: string;
  // Preview Terminal v0 (PL-018) — UI preview preferences.
  uiPreviewRefreshIntervalSeconds: number;
  uiPreviewMaxPins: number;
  uiPreviewDefaultLines: number;
  recoveryAutoDriveProviderPrompts: boolean;
  recoveryProviderAuthEnvAllowlistRaw: string;
}

export class SettingsStore {
  readonly configPath: string;

  constructor(configPath?: string) {
    this.configPath = configPath ?? DEFAULT_CONFIG_PATH;
  }

  /** Read-only references for rename preflight, including a saved value hidden by an environment override. */
  explicitValues(key: SettingsValidKey): Array<{ source: "env" | "file"; value: unknown; location: string }> {
    const values: Array<{ source: "env" | "file"; value: unknown; location: string }> = [];
    const env = readEnv(ENV_MAP[key].primary, ENV_MAP[key].legacy);
    if (env !== undefined && env !== "") values.push({ source: "env", value: env, location: ENV_MAP[key].primary });
    const file = getNestedValue(this.readConfigFile(), KEY_TO_PATH[key]);
    if (file !== undefined && file !== null && file !== "") values.push({ source: "file", value: file,
      location: `${this.configPath}: ${KEY_TO_PATH[key].join(".")}` });
    return values;
  }

  resolveOne(key: SettingsValidKey, fileConfig?: Record<string, unknown>, workspaceRoot?: string): ResolvedSetting {
    const fc = fileConfig ?? this.readConfigFile();
    assertNoRemovedContextSetting(fc);
    const wr = workspaceRoot ?? this.resolveWorkspaceRootRaw(fc);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      return this.resolveContextPressurePair(fc, wr)[key];
    }
    return this.resolveOneUnpaired(key, fc, wr);
  }

  private resolveContextPressurePair(
    fileConfig: Record<string, unknown>,
    workspaceRoot: string,
  ): Record<"health.context_pressure.warning_percent" | "health.context_pressure.critical_percent", ResolvedSetting> {
    const warningKey = "health.context_pressure.warning_percent" as const;
    const criticalKey = "health.context_pressure.critical_percent" as const;
    const warning = this.resolveOneUnpaired(warningKey, fileConfig, workspaceRoot);
    const critical = this.resolveOneUnpaired(criticalKey, fileConfig, workspaceRoot);
    if ((warning.value as number) < (critical.value as number)) {
      return { [warningKey]: warning, [criticalKey]: critical };
    }
    process.stderr.write(
      `[openrig-settings] context-pressure policy rejected: warning (${warning.value}) must be less than critical (${critical.value}); falling back to 95/99 defaults\n`,
    );
    return {
      [warningKey]: { value: 95, source: "default", defaultValue: 95 },
      [criticalKey]: { value: 99, source: "default", defaultValue: 99 },
    };
  }

  private resolveOneUnpaired(key: SettingsValidKey, fc: Record<string, unknown>, wr: string): ResolvedSetting {
    const defaultValue = getDefaultValue(key, wr);
    // These lists use environment presence at boot, including an empty value that clears the saved list.
    const allowedListEnv = key === "daemon.allowed_hosts" || key === "daemon.allowed_origins"
      ? process.env[ENV_MAP[key].primary] : undefined;
    if (allowedListEnv !== undefined) return { value: allowedListEnv, source: "env", defaultValue };
    // Slice 27 BLOCKING-FIX-2 — env override is validated; on invalid
    // env, drop the override + warn so the operator sees the
    // misconfiguration on daemon stderr (which captures-pane / log
    // surfaces). Bad env never poisons the resolved value.
    const envVal = readEnv(ENV_MAP[key].primary, ENV_MAP[key].legacy);
    if (envVal !== undefined && envVal !== "") {
      try {
        return { value: coerceAndValidate(key, envVal, wr), source: "env", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        // The slow-operation log's two settings: a value that isn't valid at start takes that value's default, not the
        // saved one (the recorder's contract: a bad value falls back to its default with a notice, never clamped).
        if (key === "daemon.slow_operations_max_bytes" || key === "daemon.slow_operations_backups") {
          process.stderr.write(`[openrig-settings] env override for ${key} rejected: ${reason}; using the default ${defaultValue}\n`);
          return { value: defaultValue, source: "default", defaultValue };
        }
        process.stderr.write(
          `[openrig-settings] env override for ${key} rejected: ${reason}; falling back to file/default\n`,
        );
      }
    }
    const fileVal = getNestedValue(fc, KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") {
      const legacyDefault = deriveLegacyWorkspaceDefault(key, wr);
      if (legacyDefault !== null && matchesLegacyWorkspaceDefault(fileVal, legacyDefault)) {
        return { value: defaultValue, source: "default", defaultValue };
      }
      if (key === "policies.claude_compaction.enabled") {
        const read = claudeCompactionEnabledFromFile(fileVal);
        if (read.warning) warnCompactionValueOnce("[openrig-settings]", read.warning);
        return { value: read.value as string | number | boolean, source: "file", defaultValue };
      }
      // Validate the file-source value too. Hand-edited config.json
      // with a bad threshold (0, "80abc", 80.5, etc.) falls back to
      // default rather than poisoning the trigger contract.
      try {
        validateTypedFileValue(key, fileVal as string | number | boolean);
        return { value: fileVal as string | number | boolean, source: "file", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[openrig-settings] file value for ${key} rejected: ${reason}; falling back to default\n`,
        );
      }
    }
    return { value: defaultValue, source: "default", defaultValue };
  }

  resolveAllWithSource(): Record<SettingsValidKey, ResolvedSetting> {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const out = {} as Record<SettingsValidKey, ResolvedSetting>;
    for (const key of SETTINGS_VALID_KEYS) {
      out[key] = this.resolveOne(key, fc, wr);
    }
    return out;
  }

  /** Project the raw resolution into a flattened config structure for daemon consumers. */
  resolveConfig(): ResolvedConfig {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    return {
      skillsRoot: this.resolveOne("skills.root", fc, wr).value as string,
      contextRoot: this.resolveOne("context.root", fc, wr).value as string,
      systemWorld: this.resolveOne("context.system_world", fc, wr).value as string,
      topologyRoot: this.resolveOne("topology.root", fc, wr).value as string,
      workspaceRoot: wr,
      workspaceSlicesRoot: this.resolveOne("workspace.slices_root", fc, wr).value as string,
      workspaceSteeringPath: this.resolveOne("workspace.steering_path", fc, wr).value as string,
      workspaceSpecsRoot: this.resolveOne("workspace.specs_root", fc, wr).value as string,
      workspaceProjectsRoot: this.resolveOne("workspace.projects_root", fc, wr).value as string,
      workspaceCatalogPath: this.resolveOne("workspace.catalog_path", fc, wr).value as string,
      workspaceOperatorSeatName: this.resolveOne("workspace.operator_seat_name", fc, wr).value as string,
      filesAllowlistRaw: this.resolveOne("files.allowlist", fc, wr).value as string,
      progressScanRootsRaw: this.resolveOne("progress.scan_roots", fc, wr).value as string,
      uiPreviewRefreshIntervalSeconds: this.resolveOne("ui.preview.refresh_interval_seconds", fc, wr).value as number,
      uiPreviewMaxPins: this.resolveOne("ui.preview.max_pins", fc, wr).value as number,
      uiPreviewDefaultLines: this.resolveOne("ui.preview.default_lines", fc, wr).value as number,
      recoveryAutoDriveProviderPrompts: this.resolveOne("recovery.auto_drive_provider_prompts", fc, wr).value as boolean,
      recoveryProviderAuthEnvAllowlistRaw: this.resolveOne("recovery.provider_auth_env_allowlist", fc, wr).value as string,
    };
  }

  /**
   * Slice 27 — read the Claude auto-compaction policy as a typed snapshot.
   * Called per-poll by ContextMonitor so live edits to ~/.openrig/config.json
   * take effect within one polling interval without daemon restart.
   */
  resolveClaudeCompactionPolicy(): ClaudeCompactionPolicy {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    return {
      preparationRoot: this.resolveOne("policies.claude_compaction.preparation_root", fc, wr).value as string,
      enabled: this.resolveOne("policies.claude_compaction.enabled", fc, wr).value as boolean,
      thresholdPercent: this.resolveOne("policies.claude_compaction.threshold_percent", fc, wr).value as number,
      preCompactInstruction: this.resolveOne("policies.claude_compaction.pre_compact_instruction", fc, wr).value as string,
      compactInstruction: this.resolveOne("policies.claude_compaction.compact_instruction", fc, wr).value as string,
      messageInline: this.resolveOne("policies.claude_compaction.message_inline", fc, wr).value as string,
      messageFilePath: this.resolveOne("policies.claude_compaction.message_file_path", fc, wr).value as string,
      postRestoreAuditInstruction: this.resolveOne("policies.claude_compaction.post_restore_audit_instruction", fc, wr).value as string,
      postRestoreAuditMode: this.resolveOne("policies.claude_compaction.post_restore_audit_mode", fc, wr).value === "with_restore" ? "with_restore" : "separate",
      liveConversationMaxDelayMinutes: this.resolveOne("policies.claude_compaction.live_conversation_max_delay_minutes", fc, wr).value as number,
    };
  }

  /** Fresh-read context-pressure detector policy; changes apply to the next projection. */
  resolveContextPressurePolicy(): ContextPressurePolicy {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const pair = this.resolveContextPressurePair(fc, wr);
    return {
      warningPercent: pair["health.context_pressure.warning_percent"].value as number,
      criticalPercent: pair["health.context_pressure.critical_percent"].value as number,
    };
  }

  // GHOST-STAGE (d) twin of the CLI ConfigStore guard: verify-readback + fail-loud. After a write,
  // re-read this.configPath (the canonical config) and confirm the value persisted; a mismatch means
  // the write silently did not take, so REFUSE loudly rather than report a phantom success
  // (config-set-success-without-persist). The daemon already writes canonical (DEFAULT_CONFIG_PATH),
  // so this is the defense-in-depth half of the paired fix.
  /** Publish a complete config without truncating the previous usable file. */
  private writeConfig(content: string): void {
    let target = this.configPath;
    // Follow config-file links just as writeFileSync did; rename the target,
    // never the link. A dangling final target is still created normally.
    for (let depth = 0; ; depth++) {
      const entry = lstatSync(target, { throwIfNoEntry: false });
      if (!entry?.isSymbolicLink()) break;
      if (depth >= 40) throw Object.assign(new Error("Too many config symlinks"), { code: "ELOOP" });
      target = path.resolve(path.dirname(target), readlinkSync(target));
    }
    const existing = statSync(target, { throwIfNoEntry: false });
    // Match direct writes: a writable directory must not bypass a read-only
    // target. Opening without truncation also checks native ACL permissions.
    if (existing) closeSync(openSync(target, "r+"));
    const temporary = `${target}.tmp-${randomUUID()}`;
    let owned = false;
    let canFallBack = true;
    try {
      // Atomic replacement requires directory create/rename permission. Keep
      // staged bytes private until the original ownership and mode are restored.
      const fd = openSync(temporary, "wx", 0o600);
      owned = true;
      // A failed data write must never retry against the original file.
      canFallBack = false;
      try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
      canFallBack = true;
      if (existing && process.platform !== "win32") {
        const staged = statSync(temporary);
        if (staged.uid !== existing.uid || staged.gid !== existing.gid) {
          try { chownSync(temporary, existing.uid, existing.gid); }
          catch (error) {
            throw Object.assign(new Error(`Cannot preserve config ownership at ${target}: ${(error as Error).message}`),
              { code: (error as NodeJS.ErrnoException).code });
          }
        }
      }
      // chown may clear permission bits, so apply the final mode afterward.
      chmodSync(temporary, existing ? existing.mode & 0o777 : 0o666 & ~process.umask());
      renameSync(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (canFallBack && (code === "EACCES" || code === "EPERM" || code === "EBUSY")) {
        // Preserve setups that permit writing the file but not replacing it,
        // such as an unwritable parent or a single-file bind mount.
        writeFileSync(target, content, "utf-8");
        return;
      }
      throw error;
    } finally {
      if (owned) try { unlinkSync(temporary); } catch { /* Renamed or already removed. */ }
    }
  }

  private verifyPersisted(keyPath: string[], expected: unknown): void {
    let reread: Record<string, unknown>;
    try {
      reread = JSON.parse(readFileSync(this.configPath, "utf-8")) as Record<string, unknown>;
    } catch (e) {
      throw new Error(
        `config write did NOT persist: could not read it back at ${this.configPath} (${(e as Error).message}). Refusing to report success.`,
      );
    }
    const got = getNestedValue(reread, keyPath);
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      throw new Error(
        `config write did NOT persist to ${this.configPath}: it still shows ${JSON.stringify(got)} for [${keyPath.join(".")}] (expected ${JSON.stringify(expected)}). Refusing to report a phantom success.`,
      );
    }
  }

  set(key: string, value: string): void {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: the ONE registered dynamic class is accepted here;
    // every OTHER unknown key keeps the reject-loud behavior below
    // byte-for-byte.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const coercedDyn = coerceFeedHostSubscriptionValue(key, value);
      const fcDyn = this.readConfigFile();
      setNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      mkdirSync(path.dirname(this.configPath), { recursive: true });
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      this.verifyPersisted(["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      return;
    }
    if (!isSettingsValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${SETTINGS_VALID_KEYS.join(", ")}`);
    }
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    let coerced = coerceAndValidate(key, value, wr);
    // The empty default leaves this key as text. Save valid limits as numbers
    // for the CLI while preserving the API's handling of other inputs.
    if (key === "ui.terminal.max_live_terminals" && /^\d+$/.test(value.trim())) {
      const limit = Number(value);
      if (Number.isSafeInteger(limit) && limit > 0) coerced = limit;
    }
    setNestedValue(fc, KEY_TO_PATH[key], coerced);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      const warning = getNestedValue(fc, KEY_TO_PATH["health.context_pressure.warning_percent"])
        ?? getDefaultValue("health.context_pressure.warning_percent", wr);
      const critical = getNestedValue(fc, KEY_TO_PATH["health.context_pressure.critical_percent"])
        ?? getDefaultValue("health.context_pressure.critical_percent", wr);
      if ((warning as number) >= (critical as number)) {
        throw new Error(`Invalid context-pressure policy: warning (${warning}) must be less than critical (${critical})`);
      }
    }
    mkdirSync(path.dirname(this.configPath), { recursive: true });
    this.writeConfig(JSON.stringify(fc, null, 2) + "\n");
    this.verifyPersisted(KEY_TO_PATH[key], coerced);
    if (key === "daemon.allowed_origins") for (const note of ignoredOriginEntries(value)) process.stderr.write(`[openrig-settings] warning: ${note}\n`);
  }

  /** OPR.0.4.4.15 — resolve one dynamic feed-host subscription key.
   *  File-or-default only (no env mapping for the dynamic class in v1);
   *  default false = not subscribed. Returns null for keys outside the
   *  registered class. */
  resolveFeedHostSubscription(key: string): ResolvedSetting | null {
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (!feedHost) return null;
    const fc = this.readConfigFile();
    const fileVal = getNestedValue(fc, ["feed", "subscriptions", feedHost.hostId, "enabled"]);
    if (typeof fileVal === "boolean") return { value: fileVal, source: "file", defaultValue: false };
    return { value: false, source: "default", defaultValue: false };
  }

  /** OPR.0.4.4.15 — enumerate persisted per-host subscriptions (the
   *  aggregator's read). Reserved segments and non-conforming shapes are
   *  WARNED and IGNORED (the ratified guard: operator error surfaces
   *  visibly, never misparses, never rejects the whole config). */
  listFeedHostSubscriptions(): Array<{ hostId: string; enabled: boolean }> {
    const fc = this.readConfigFile();
    const subs = getNestedValue(fc, ["feed", "subscriptions"]);
    if (subs === null || subs === undefined || typeof subs !== "object" || Array.isArray(subs)) return [];
    const out: Array<{ hostId: string; enabled: boolean }> = [];
    for (const [segment, node] of Object.entries(subs as Record<string, unknown>)) {
      if (node === null || typeof node !== "object" || Array.isArray(node)) continue; // flat toggle leaves — not host nodes
      if (FEED_HOST_RESERVED_SEGMENTS.has(segment) || !/^[A-Za-z0-9_.-]+$/.test(segment)) {
        process.stderr.write(
          `[openrig-settings] feed.subscriptions.${segment} ignored as a host subscription: segment is ${FEED_HOST_RESERVED_SEGMENTS.has(segment) ? "a reserved toggle name" : "not a valid host id segment ([A-Za-z0-9_.-]+)"}\n`,
        );
        continue;
      }
      const enabled = (node as Record<string, unknown>)["enabled"];
      if (typeof enabled !== "boolean") {
        process.stderr.write(`[openrig-settings] feed.subscriptions.${segment}.enabled ignored: expected boolean, got ${JSON.stringify(enabled)}\n`);
        continue;
      }
      out.push({ hostId: segment, enabled });
    }
    return out;
  }

  reset(key?: string): void {
    if (key === undefined) {
      try { unlinkSync(this.configPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return;
    }
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic-class reset removes the whole host node
    // (unsubscribe leaves no residue).
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      if (!existsSync(this.configPath)) return;
      const fcDyn = this.readConfigFile();
      const parent = getNestedValue(fcDyn, ["feed", "subscriptions"]) as Record<string, unknown> | undefined;
      if (parent && feedHost.hostId in parent) delete parent[feedHost.hostId];
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      return;
    }
    if (!isSettingsValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${SETTINGS_VALID_KEYS.join(", ")}`);
    }
    if (!existsSync(this.configPath)) return;
    const fc = this.readConfigFile();
    const parts = KEY_TO_PATH[key];
    const parentParts = parts.slice(0, -1);
    const parent = getNestedValue(fc, parentParts) as Record<string, unknown> | undefined;
    if (parent && parts[parts.length - 1]! in parent) {
      delete parent[parts[parts.length - 1]!];
      if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
        const workspaceRoot = this.resolveWorkspaceRootRaw(fc);
        const warning = getNestedValue(fc, KEY_TO_PATH["health.context_pressure.warning_percent"])
          ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot);
        const critical = getNestedValue(fc, KEY_TO_PATH["health.context_pressure.critical_percent"])
          ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot);
        if ((warning as number) >= (critical as number)) {
          throw new Error(`Invalid context-pressure policy: warning (${warning}) must be less than critical (${critical})`);
        }
      }
      pruneEmptyAncestors(fc, parentParts);
    }
    this.writeConfig(JSON.stringify(fc, null, 2) + "\n");
  }

  private resolveWorkspaceRootRaw(fileConfig: Record<string, unknown>): string {
    const envVal = readEnv(ENV_MAP["workspace.root"].primary, ENV_MAP["workspace.root"].legacy);
    if (envVal) return envVal;
    const fileVal = getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined;
    if (fileVal) return fileVal;
    return DEFAULT_WORKSPACE_ROOT;
  }

  private readConfigFile(): Record<string, unknown> {
    let parsed: Record<string, unknown> = {};
    if (existsSync(this.configPath)) {
      const raw = readFileSync(this.configPath, "utf-8");
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error(
          `Config file at ${this.configPath} is malformed. Fix the JSON or reset with: rig config reset`,
        );
      }
    }
    assertNoRemovedContextSetting(parsed);
    return parsed;
  }
}

// --- User Settings v0: shared decoders ---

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
