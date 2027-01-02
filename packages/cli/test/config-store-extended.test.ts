// User Settings v0 — extended ConfigStore + init-workspace tests.
//
// Pins the load-bearing behaviors of the v0 extension:
//   - new keys parse + validate; legacy 5 keys' behavior preserved
//   - per-subdir override resolution (workspace.root / per-subdir overrides / default)
//   - env > file > default precedence for new keys
//   - UEP env-var graduation: OPENRIG_FILES_ALLOWLIST + OPENRIG_PROGRESS_SCAN_ROOTS still work
//   - reset(key) clears one key; bare reset deletes the file
//   - parseNamedPairs decodes the named-pair format
//   - init-workspace creates the canonical project scaffold; idempotent

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ConfigStore,
  VALID_KEYS,
  parseNamedPairs,
  deriveWorkspaceDefault,
  ignoredOriginEntries,
} from "../src/config-store.js";
import { configCommand } from "../src/commands/config.js";
import { initWorkspaceCommand, runInitWorkspace } from "../src/commands/config-init-workspace.js";

// P6/D12-residue: config-store captures DEFAULT_WORKSPACE_ROOT at MODULE-LOAD from
// OPENRIG_HOME, so a beforeEach set is too late (module-load-env-capture). Point
// OPENRIG_HOME at a fresh temp BEFORE the import graph loads (vi.hoisted), never the
// seat's real home and never a fall-through to ~/.openrig (foreign on-box state).
const HOISTED_HOME: string = vi.hoisted(() => {
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "config-store-home-")) as string;
  process.env["OPENRIG_HOME"] = home;
  return home;
});

function clearEnv(): () => void {
  const keysToClear = [
    // P6/D12-residue: snapshot+clear the HOME vars too so a per-test tmp home can be
    // set (beforeEach) and restored. Leaving OPENRIG_HOME as the seat's value leaked
    // its custom home into default-path resolution; UNSETTING it would fall through
    // to the REAL ~/.openrig (foreign on-box state) — so tests set a fresh tmp home.
    "OPENRIG_HOME", "RIGGED_HOME",
    "OPENRIG_PORT", "OPENRIG_HOST", "OPENRIG_DB", "OPENRIG_TMUX_SERVER", "OPENRIG_TERMINAL_FIXED_GEOMETRY", "OPENRIG_DAEMON_DB_CONFLICT",
    "OPENRIG_DAEMON_START_READINESS_WAIT_SECONDS",
    "OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS",
    "OPENRIG_TRANSCRIPTS_ENABLED", "OPENRIG_TRANSCRIPTS_PATH",
    "OPENRIG_TRANSCRIPTS_LINES", "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS",
    "OPENRIG_WORKSPACE_ROOT", "OPENRIG_WORKSPACE_SLICES_ROOT",
    "OPENRIG_WORKSPACE_STEERING_PATH", "OPENRIG_WORKSPACE_FIELD_NOTES_ROOT",
    "OPENRIG_WORKSPACE_SPECS_ROOT", "OPENRIG_DOGFOOD_EVIDENCE_ROOT",
    "OPENRIG_WORKSPACE_PROJECTS_ROOT", "OPENRIG_WORKSPACE_CATALOG_PATH",
    "OPENRIG_CONTEXT_ROOT", "OPENRIG_CONTEXT_SYSTEM_WORLD", "OPENRIG_CONTEXT_PACKS_ROOT",
    "OPENRIG_HEALTH_CONTEXT_PRESSURE_WARNING_PERCENT",
    "OPENRIG_HEALTH_CONTEXT_PRESSURE_CRITICAL_PERCENT",
    "OPENRIG_FILES_ALLOWLIST", "OPENRIG_PROGRESS_SCAN_ROOTS",
    "OPENRIG_UI_PREVIEW_REFRESH_INTERVAL_SECONDS",
    "OPENRIG_UI_PREVIEW_MAX_PINS", "OPENRIG_UI_PREVIEW_DEFAULT_LINES",
    "OPENRIG_RECOVERY_AUTO_DRIVE_PROVIDER_PROMPTS",
    "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST",
    "OPENRIG_AGENTS_ADVISOR_SESSION", "OPENRIG_AGENTS_OPERATOR_SESSION",
    "OPENRIG_FEED_SUBSCRIPTIONS_ACTION_REQUIRED", "OPENRIG_FEED_SUBSCRIPTIONS_APPROVALS",
    "OPENRIG_FEED_SUBSCRIPTIONS_SHIPPED", "OPENRIG_FEED_SUBSCRIPTIONS_PROGRESS",
    "OPENRIG_FEED_SUBSCRIPTIONS_AUDIT_LOG",
    "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED",
    "OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS",
    "OPENRIG_RETENTION_SEND_LOG_TEXT_DAYS",
    "OPENRIG_RETENTION_EXEC_RUN_EVENTS_DAYS",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_PREPARATION_ROOT",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_INLINE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_FILE_PATH",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_MODE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_LIVE_CONVERSATION_MAX_DELAY_MINUTES",
    "OPENRIG_POLICIES_IDLE_GATE_QITEM_SCAN_INTERVAL_SECONDS",
    "OPENRIG_POLICIES_IDLE_GATE_QITEM_ACTIVE_WAKE_INTERVAL_SECONDS",
    "RIGGED_PORT", "RIGGED_HOST", "RIGGED_DB",
    "RIGGED_TRANSCRIPTS_ENABLED", "RIGGED_TRANSCRIPTS_PATH",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keysToClear) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  return () => {
    for (const k of keysToClear) {
      if (saved[k] !== undefined) process.env[k] = saved[k]!;
      else delete process.env[k];
    }
  };
}

describe("ConfigStore — extended namespaces (User Settings v0)", () => {
  let tmpDir: string;
  let configPath: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "config-store-ext-"));
    configPath = join(tmpDir, "config.json");
    restoreEnv = clearEnv();
    // Keep OPENRIG_HOME on the module-load temp (clearEnv cleared it); runtime home
    // reads stay hermetic and consistent with the import-captured default.
    process.env["OPENRIG_HOME"] = HOISTED_HOME;
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it("resolves tmux isolation from the shared config and environment with a strict mode", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolve().terminal.tmuxServer).toBe("inherit");
    store.set("terminal.tmux_server", "isolated");
    expect(store.resolve().terminal.tmuxServer).toBe("isolated");
    process.env.OPENRIG_TMUX_SERVER = "inherit";
    expect(store.resolve().terminal.tmuxServer).toBe("inherit");
    expect(() => store.set("terminal.tmux_server", "isolate")).toThrow('must be "inherit" or "isolated"');
  });

  it("persists and validates the restore audit mode with env > file > default resolution", () => {
    const store = new ConfigStore(configPath), key = "policies.claude_compaction.post_restore_audit_mode";
    expect(store.resolve().policies.claudeCompaction.postRestoreAuditMode).toBe("separate");
    store.set(key, "with_restore");
    expect(new ConfigStore(configPath).resolve().policies.claudeCompaction.postRestoreAuditMode).toBe("with_restore");
    for (const value of ["", "auto", "WITH_RESTORE", "with_restore ", "true"]) expect(() => store.set(key, value)).toThrow(/must be/);
    vi.stubEnv("OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_MODE", "separate");
    expect(store.resolve().policies.claudeCompaction.postRestoreAuditMode).toBe("separate");
    vi.stubEnv("OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_MODE", "invalid");
    expect(store.resolve().policies.claudeCompaction.postRestoreAuditMode).toBe("with_restore");
    vi.unstubAllEnvs();
    writeFileSync(configPath, JSON.stringify({policies:{claudeCompaction:{postRestoreAuditMode:["with_restore"]}}}));
    expect(store.resolve().policies.claudeCompaction.postRestoreAuditMode).toBe("separate");
  });

  it("VALID_KEYS includes legacy, user-settings, ui.preview, recovery, agents, feed, and transcript-rotation keys", () => {
    const expected = [
      "daemon.port", "daemon.host", "daemon.db_conflict", "daemon.seat_poll_interval_ms", "daemon.identity_poll_interval_ms",
      // #3637 — how long a start waits for its child's readiness.
      "daemon.start_readiness_wait_seconds",
      "daemon.queue_wait_max_seconds",
      // The browser boundary's two allowlists, saved.
      "daemon.allowed_hosts", "daemon.allowed_origins",
      // The slow-operation log's size and rotated-file count.
      "daemon.slow_operations_max_bytes", "daemon.slow_operations_backups",
      // OPR.0.4.6.MH1 FR-1/FR-4 — host-selection pointer + own-host name.
      "host.selected",
      "host.name",
      // OPR.0.4.6.WF5 FR-2 — the host-level maturity-dial default.
      "workflow.exception_routing",
      "db.path",
      "transcripts.enabled", "transcripts.path",
      // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
      "transcripts.lines", "transcripts.poll_interval_seconds",
      "workspace.root", "workspace.slices_root", "workspace.steering_path",
      "workspace.specs_root", "workspace.projects_root",
      "workspace.catalog_path",
      // OPR.0.5.3.6 D1 — the topology tree root (instance at its top).
      "topology.root",
      "context.root",
      "context.system_world",
      "specs.builtins_visible",
      "skills.root",
      "skills.router_line.enabled",
      "skills.core_leave_out",
      "onboarding.default_pack.enabled",
      "launch.non_interruptive",
      "launch.codex_login_shell",
      "launch.claude_sideload",
      "health.context_pressure.warning_percent",
      "health.context_pressure.critical_percent",
      "files.allowlist",
      // The local Studio Files service's socket (the roots it serves are saved through it).
      "files.studio_socket",
      "progress.scan_roots",
      "ui.preview.refresh_interval_seconds", "ui.preview.max_pins", "ui.preview.default_lines", "ui.timezone",
      "ui.enabled",
      "press.enabled",
      // Require sign-in: the managed Studio's environment file.
      "studio.environment_file",
      "ui.topology_remote_seats",
      // The legacy web client's cap on simultaneously-live terminals; the daemon store
      // resolves it, so `rig config` must accept it too.
      "ui.terminal.max_live_terminals",
      "recovery.auto_drive_provider_prompts",
      "recovery.provider_auth_env_allowlist",
      // V1 attempt-3 Phase 4 — Advisor/Operator placeholders.
      "agents.advisor_session", "agents.operator_session",
      // V0.3.1 slice 05 kernel-rig-as-default — operator seat name
      // read by daemon mission-control + UI; default
      // `operator-${USER}@kernel` derived in resolve().
      "workspace.operator_seat_name",
      // V1 attempt-3 Phase 5 P5-3 — For You feed subscription toggles.
      "feed.subscriptions.action_required",
      "feed.subscriptions.approvals",
      "feed.subscriptions.shipped",
      "feed.subscriptions.progress",
      "feed.subscriptions.audit_log",
      // plugin-primitive Phase 3a slice 3.5 — Codex feature flag.
      "runtime.codex.hooks_enabled",
      "runtime.codex.prereview_window_seconds",
      "runtime.readiness_timeout_seconds",
      // Slice 27 — Claude auto-compaction policy. SC-29 EXCEPTION #10.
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
      // OPR.0.5.1 51-06 W2c — tunable watchdog auto-registration cadence.
      "policies.idle_gate_qitem.scan_interval_seconds",
      "policies.idle_gate_qitem.active_wake_interval_seconds",
      // B6 founder ruling — auto-registration is not default-on.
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
      // OPR.0.4.6.02 S1 — inner-tmux status-bar launch default (static bool).
      "terminal.status_bar",
      "terminal.tmux_server",
      "terminal.history_limit",
      "terminal.fixed_geometry",
      "terminal.inherit_tmux_environment",
      "terminal.macos_app",
      // Slice 15 (OPR.0.7.0.15) — compact command-output defaults switch.
      "output.compact",
      // Slice 15 P5 — the whoami peer bound under output.compact.
      "output.whoami_peers",
      "output.rebuild_recaps",
      // Slice 01 (OPR.0.7.0.1) — Codex usage windows switch.
      "provider.usage_windows",
      // The providers chosen at rig setup --providers, which kernel boot honours.
      "provider.selected",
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
      // Slice 22 (OPR.0.7.2.22) — typed decisions, off by default.
      "decisions.enabled",
      "decisions.consumers",
      "decisions.template_dir",
      "acp.to",
      // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs.
      "retention.enabled",
      "retention.recaps_keep",
      "retention.transitions_days",
      "retention.watchdog_days",
      "retention.usage_samples_days", // how long usage samples are kept
      "retention.watchdog_keep_per_job",
      "retention.stream_days", // slice 22 outcome 9: stream retention
      "retention.stream_max_items",
      "retention.exec_run_events_days", // #4903: exec run events, by age after the run's outcome
      "retention.events_days", // the history-only event types of events
      "retention.closed_content_days", // closed-work erasure: content
      "retention.closed_metadata_days", // closed-work erasure: the row, keeping its id
      "retention.send_log_text_days", // the send log: a completed message's text
      "retention.erasure_ledger", // queue erasure's replay ledger file
      "stream.intake",
      "retention.batch_size",
      "queue.pickup_stall_threshold_minutes",
      // S02 — standing-stuck-sweep cadence + unclaimed-obligation age + pass row cap.
      "queue.stuck_sweep_interval_seconds",
      "queue.stuck_sweep_unclaimed_age_minutes",
      "queue.stuck_sweep_max_rows_per_pass",
      // S01 — wake-or-escalate ladder knobs.
      "queue.wake_retry_interval_seconds",
      "queue.wake_retry_cap",
      "queue.wake_unconfirmed_window_minutes",
      "queue.wake_swap_grace_seconds",
      "queue.wake_human_rung",
    ];
    expect([...VALID_KEYS]).toEqual(expected);
  });

  it("defaults database conflict handling to warn and persists the optional stop", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("daemon.db_conflict")).toBe("warn");
    store.set("daemon.db_conflict", "stop");
    expect(store.get("daemon.db_conflict")).toBe("stop");
    expect(() => store.set("daemon.db_conflict", "always")).toThrow(/warn or stop/);
  });

  it("defaults stream.intake to queue.worker and validates destinations", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("stream.intake")).toBe("queue.worker");
    store.set("stream.intake", "off");
    expect(store.get("stream.intake")).toBe("off");
    store.set("stream.intake", "lead@kernel");
    expect(store.get("stream.intake")).toBe("lead@kernel");
    expect(() => store.set("stream.intake", "invalid-bare-seat")).toThrow(/Invalid value for stream.intake/);
  });

  it("resolves context.root from the canonical default and OPENRIG_CONTEXT_ROOT", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("context.root")).toMatchObject({
      value: join(HOISTED_HOME, "context"),
      source: "default",
    });

    process.env["OPENRIG_CONTEXT_ROOT"] = join(tmpDir, "context-library");
    expect(store.resolve().context.root).toBe(join(tmpDir, "context-library"));
  });

  it("defaults the advisor session to the kernel's advisor seat", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("agents.advisor_session")).toMatchObject({ value: "advisor-lead@kernel", source: "default" });
  });

  it("defaults provider.selected to empty and accepts only claude, codex or both", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("provider.selected")).toMatchObject({ value: "", source: "default" });
    store.set("provider.selected", "codex");
    expect(store.resolveWithSource("provider.selected")).toMatchObject({ value: "codex", source: "file" });
    expect(store.resolve().provider.selected).toBe("codex");
    for (const raw of ["gemini", "both", "claude,", "Claude", "claude codex"]) {
      expect(() => store.set("provider.selected", raw)).toThrow(/provider\.selected/);
    }
  });

  it("resolves context.system_world with visible default, file, and env provenance", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("context.system_world")).toMatchObject({ value: "default", source: "default" });
    store.set("context.system_world", "operator/system-world.yaml");
    expect(store.resolveWithSource("context.system_world")).toMatchObject({ value: "operator/system-world.yaml", source: "file" });
    process.env["OPENRIG_CONTEXT_SYSTEM_WORLD"] = "disabled";
    expect(store.resolve().context.systemWorld).toBe("disabled");
  });

  it("refuses every removed context.packs_root input with context.root guidance", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.get("context.packs_root")).toThrow(/removed.*context\.root/i);

    writeFileSync(configPath, JSON.stringify({ context: { packsRoot: "/legacy" } }));
    expect(() => store.resolve()).toThrow(/context\.packs_root.*context\.root/i);

    writeFileSync(configPath, "{}\n");
    process.env["OPENRIG_CONTEXT_PACKS_ROOT"] = "/legacy-env";
    expect(() => store.resolve()).toThrow(/OPENRIG_CONTEXT_PACKS_ROOT.*OPENRIG_CONTEXT_ROOT/i);
  });

  it("W2c idle-gate-qitem cadence defaults to scan=60 and active-wake=900; B6 gate defaults off/empty", () => {
    const config = new ConfigStore(configPath).resolve();
    const idleGate = (config.policies as typeof config.policies & {
      idleGateQitem?: { scanIntervalSeconds: number; activeWakeIntervalSeconds: number; autoRegister: string; optInSessions: string };
    }).idleGateQitem;
    expect(idleGate).toEqual({
      scanIntervalSeconds: 60,
      activeWakeIntervalSeconds: 900,
      autoRegister: "off",
      optInSessions: "",
    });
  });

  it("S04 founder default exposes a 3-minute pickup stall threshold", () => {
    const setting = new ConfigStore(configPath).resolveWithSource(
      "queue.pickup_stall_threshold_minutes" as never,
    );
    expect(setting).toMatchObject({ value: 3, source: "default", defaultValue: 3 });
  });

  it("local user guard is opt-in and resolves the file/env twins", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("transport.local_user_guard")).toMatchObject({ value: false, source: "default" });
    store.set("transport.local_user_guard", "true");
    expect(store.resolve().transport.localUserGuard).toBe(true);
    try {
      process.env.OPENRIG_TRANSPORT_LOCAL_USER_GUARD = "false";
      expect(store.resolveWithSource("transport.local_user_guard")).toMatchObject({ value: false, source: "env" });
    } finally { delete process.env.OPENRIG_TRANSPORT_LOCAL_USER_GUARD; }
  });

  it("transport.verify_input_box defaults off, resolves its env twin, and appears in the resolved config", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("transport.verify_input_box")).toMatchObject({ value: false, source: "default", defaultValue: false });
    const transportDefaults = {
      localUserGuard: false, draftDelivery: "deliver", retryEnabled: true,
      retryBaseMs: 1_000, retryCapMs: 30_000, retryAttempts: 6,
    };
    expect(store.resolve().transport).toEqual({ ...transportDefaults, verifyInputBox: false });
    try {
      process.env.OPENRIG_TRANSPORT_VERIFY_INPUT_BOX = "1";
      expect(store.resolveWithSource("transport.verify_input_box")).toMatchObject({ value: true, source: "env" });
      expect(store.resolve().transport).toEqual({ ...transportDefaults, verifyInputBox: true });
    } finally {
      delete process.env.OPENRIG_TRANSPORT_VERIFY_INPUT_BOX;
    }
  });

  it("resolves the daemon start wait from default, file and env, accepts waits above 600 up to the Node timer bound, and refuses the rest", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("daemon.start_readiness_wait_seconds")).toMatchObject({ value: 180, source: "default" });
    expect(store.resolve().daemon.startReadinessWaitSeconds).toBe(180);
    store.set("daemon.start_readiness_wait_seconds", "240");
    expect(store.resolveWithSource("daemon.start_readiness_wait_seconds")).toMatchObject({ value: 240, source: "file" });
    expect(store.resolve().daemon.startReadinessWaitSeconds).toBe(240);
    process.env["OPENRIG_DAEMON_START_READINESS_WAIT_SECONDS"] = "30";
    expect(store.resolveWithSource("daemon.start_readiness_wait_seconds")).toMatchObject({ value: 30, source: "env" });
    // Above 600 (a 15-minute start), up to the Node timer bound on the TUI's budget.
    for (const value of ["900", "2147464"]) expect(() => store.set("daemon.start_readiness_wait_seconds", value)).not.toThrow();
    for (const value of ["0", "2147465", "1.5", "45junk", "abc"]) {
      expect(() => store.set("daemon.start_readiness_wait_seconds", value)).toThrow(/Invalid value for daemon\.start_readiness_wait_seconds/);
    }
  });

  it("resolves the queue wait ceiling and rejects settings that would shorten today's waits or overflow", () => {
    const store = new ConfigStore(configPath);
    const key = "daemon.queue_wait_max_seconds";
    expect(store.resolveWithSource(key)).toMatchObject({ value: 50, source: "default" });
    store.set(key, "600");
    expect(store.resolve().daemon.queueWaitMaxSeconds).toBe(600);
    process.env.OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS = "900";
    expect(store.resolveWithSource(key)).toMatchObject({ value: 900, source: "env" });
    for (const value of ["49", "60.5", "60junk", "2147483"]) {
      expect(() => store.set(key, value)).toThrow(/Invalid value for daemon\.queue_wait_max_seconds/);
    }
  });

  it("configures the launch readiness window with strict bounds and env precedence", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("runtime.readiness_timeout_seconds")).toMatchObject({ value: 30, source: "default" });
    store.set("runtime.readiness_timeout_seconds", "45");
    expect(store.resolve().runtime.readinessTimeoutSeconds).toBe(45);
    process.env["OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS"] = "60";
    expect(store.resolveWithSource("runtime.readiness_timeout_seconds")).toMatchObject({ value: 60, source: "env" });
    for (const value of ["0", "601", "2.5", "45junk"]) {
      expect(() => store.set("runtime.readiness_timeout_seconds", value)).toThrow(/integer in \[1, 600\]/);
    }
  });

  it("configures the Codex pre-review window off by default, clamps out-of-range integers, env precedence, and rejects fractional/junk input", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("runtime.codex.prereview_window_seconds")).toMatchObject({ value: 0, source: "default" });
    store.set("runtime.codex.prereview_window_seconds", "45");
    expect(store.resolve().runtime.codex.prereviewWindowSeconds).toBe(45);
    process.env["OPENRIG_RUNTIME_CODEX_PREREVIEW_WINDOW_SECONDS"] = "30";
    expect(store.resolveWithSource("runtime.codex.prereview_window_seconds")).toMatchObject({ value: 30, source: "env" });
    delete process.env["OPENRIG_RUNTIME_CODEX_PREREVIEW_WINDOW_SECONDS"];
    store.set("runtime.codex.prereview_window_seconds", "121");
    expect(store.resolve().runtime.codex.prereviewWindowSeconds).toBe(120);
    store.set("runtime.codex.prereview_window_seconds", "-1");
    expect(store.resolve().runtime.codex.prereviewWindowSeconds).toBe(0);
    for (const value of ["2.5", "45junk"]) {
      expect(() => store.set("runtime.codex.prereview_window_seconds", value)).toThrow(/whole number/);
    }
  });

  it("exposes mutable 95/99 context-pressure thresholds with strict ordering and provenance", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("health.context_pressure.warning_percent")).toMatchObject({
      value: 95,
      source: "default",
      defaultValue: 95,
    });
    expect(store.resolveWithSource("health.context_pressure.critical_percent")).toMatchObject({
      value: 99,
      source: "default",
      defaultValue: 99,
    });
    expect(store.resolve().health.contextPressure).toEqual({ warningPercent: 95, criticalPercent: 99 });

    store.set("health.context_pressure.critical_percent", "100");
    store.set("health.context_pressure.warning_percent", "99");
    expect(store.resolve().health.contextPressure).toEqual({ warningPercent: 99, criticalPercent: 100 });
    expect(store.resolveWithSource("health.context_pressure.warning_percent").source).toBe("file");
    expect(() => store.set("health.context_pressure.critical_percent", "97")).toThrow(/warning.*critical/i);

    for (const raw of ["0", "101", "95.5", "95junk"]) {
      expect(() => store.set("health.context_pressure.warning_percent", raw)).toThrow(/integer/i);
    }

    const persistedBeforeReset = readFileSync(configPath, "utf-8");
    expect(() => store.reset("health.context_pressure.critical_percent")).toThrow(/warning.*critical/i);
    expect(readFileSync(configPath, "utf-8")).toBe(persistedBeforeReset);
    expect(JSON.parse(persistedBeforeReset)).toMatchObject({
      health: { contextPressure: { warningPercent: 99, criticalPercent: 100 } },
    });
    expect(store.resolveWithSource("health.context_pressure.warning_percent")).toMatchObject({ value: 99, source: "file" });
    expect(store.resolveWithSource("health.context_pressure.critical_percent")).toMatchObject({ value: 100, source: "file" });

    store.reset("health.context_pressure.warning_percent");
    store.reset("health.context_pressure.critical_percent");
    expect(store.resolve().health.contextPressure).toEqual({ warningPercent: 95, criticalPercent: 99 });
  });

  it("explains that saved context-pressure pair validation excludes environment overrides", () => {
    const store = new ConfigStore(configPath);
    process.env.OPENRIG_HEALTH_CONTEXT_PRESSURE_WARNING_PERCENT = "50";
    expect(() => store.set("health.context_pressure.critical_percent", "80"))
      .toThrow(/config-file pair: warning \(95\).*critical \(80\).*each process resolves configuration/);
    expect(existsSync(configPath)).toBe(false);
    store.set("health.context_pressure.critical_percent", "100");
    store.set("health.context_pressure.warning_percent", "99");
    const before = readFileSync(configPath, "utf8");
    expect(() => store.reset("health.context_pressure.critical_percent"))
      .toThrow(/config-file pair: warning \(99\).*critical \(99\).*each process resolves configuration/);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("rig config set retention.events_days 3 succeeds and rig config get returns 3", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const oldExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await configCommand(configPath, { probeDaemonRunning: async () => false })
        .parseAsync(["node", "rig", "set", "retention.events_days", "3"]);
      expect(process.exitCode).toBeUndefined();
      expect(error).not.toHaveBeenCalled();
      log.mockClear();
      await configCommand(configPath, { probeDaemonRunning: async () => false })
        .parseAsync(["node", "rig", "get", "retention.events_days"]);
      expect(process.exitCode).toBeUndefined();
      expect(log.mock.calls.flat().join(" ")).toMatch(/\b3\b/);
      expect(new ConfigStore(configPath).get("retention.events_days")).toBe(3);
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = oldExitCode;
    }
  });

  it("shows the file-pair explanation through the config command", async () => {
    process.env.OPENRIG_HEALTH_CONTEXT_PRESSURE_WARNING_PERCENT = "50";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const oldExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await configCommand(configPath, { probeDaemonRunning: async () => false })
        .parseAsync(["node", "rig", "set", "health.context_pressure.critical_percent", "80"]);
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls.flat().join(" ")).toContain("config-file pair: warning (95)");
      expect(existsSync(configPath)).toBe(false);
    } finally {
      error.mockRestore();
      process.exitCode = oldExitCode;
    }
  });

  it("S01 wake ladder exposes retry cadence, cap, unconfirmed window, and swap grace defaults", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("queue.wake_retry_interval_seconds" as never)).toMatchObject({
      value: 300,
      source: "default",
      defaultValue: 300,
    });
    expect(store.resolveWithSource("queue.wake_retry_cap" as never)).toMatchObject({
      value: 3,
      source: "default",
      defaultValue: 3,
    });
    expect(store.resolveWithSource("queue.wake_unconfirmed_window_minutes" as never)).toMatchObject({
      value: 30,
      source: "default",
      defaultValue: 30,
    });
    expect(store.resolveWithSource("queue.wake_swap_grace_seconds" as never)).toMatchObject({
      value: 180,
      source: "default",
      defaultValue: 180,
    });
  });

  it("S02 standing stuck sweep exposes its cadence and unclaimed-age defaults", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("queue.stuck_sweep_interval_seconds" as never)).toMatchObject({
      value: 300,
      source: "default",
      defaultValue: 300,
    });
    expect(store.resolveWithSource("queue.stuck_sweep_unclaimed_age_minutes" as never)).toMatchObject({
      value: 60,
      source: "default",
      defaultValue: 60,
    });
    expect(store.resolveWithSource("queue.stuck_sweep_max_rows_per_pass" as never)).toMatchObject({
      value: 200,
      source: "default",
      defaultValue: 200,
    });
  });

  it("queue integer settings reject partial and fractional strings", () => {
    const store = new ConfigStore(configPath);
    for (const key of [
      "queue.pickup_stall_threshold_minutes",
      "queue.stuck_sweep_interval_seconds",
      "queue.stuck_sweep_unclaimed_age_minutes",
    ]) {
      for (const raw of ["3junk", "60.5"]) {
        expect(() => store.set(key, raw), `${key} must reject ${raw}`)
          .toThrow(/positive integer/i);
      }
    }
    for (const raw of ["3junk", "60.5", "-1"]) {
      expect(() => store.set("queue.stuck_sweep_max_rows_per_pass", raw), `queue.stuck_sweep_max_rows_per_pass must reject ${raw}`)
        .toThrow(/non-negative integer/i);
    }
    expect(() => store.set("queue.stuck_sweep_max_rows_per_pass", "0")).not.toThrow();
    expect(store.get("queue.stuck_sweep_max_rows_per_pass")).toBe(0);
  });

  it("W2c idle-gate-qitem cadence resolves env over file", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("policies.idle_gate_qitem.scan_interval_seconds", "120")).not.toThrow();
    expect(() => store.set("policies.idle_gate_qitem.active_wake_interval_seconds", "1800")).not.toThrow();
    expect(store.resolveWithSource("policies.idle_gate_qitem.scan_interval_seconds"))
      .toMatchObject({ value: 120, source: "file" });
    expect(store.resolveWithSource("policies.idle_gate_qitem.active_wake_interval_seconds"))
      .toMatchObject({ value: 1800, source: "file" });

    process.env.OPENRIG_POLICIES_IDLE_GATE_QITEM_SCAN_INTERVAL_SECONDS = "30";
    process.env.OPENRIG_POLICIES_IDLE_GATE_QITEM_ACTIVE_WAKE_INTERVAL_SECONDS = "450";
    expect(store.resolveWithSource("policies.idle_gate_qitem.scan_interval_seconds"))
      .toMatchObject({ value: 30, source: "env" });
    expect(store.resolveWithSource("policies.idle_gate_qitem.active_wake_interval_seconds"))
      .toMatchObject({ value: 450, source: "env" });
  });

  it("W2c idle-gate-qitem cadence rejects zero, negative, fractional, and partial numbers", () => {
    const store = new ConfigStore(configPath);
    for (const key of [
      "policies.idle_gate_qitem.scan_interval_seconds",
      "policies.idle_gate_qitem.active_wake_interval_seconds",
    ]) {
      for (const raw of ["0", "-1", "1.5", "60abc"]) {
        expect(() => store.set(key, raw), `${key} must reject ${raw}`)
          .toThrow(/positive integer/i);
      }
    }
  });

  it("retention.events_days: set 3 then get 3, default 0 (keep), 0 accepted, negative and non-integer refused", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("retention.events_days")).toBe(0);
    expect(store.resolve().retention.eventsDays).toBe(0);
    store.set("retention.events_days", "3");
    expect(store.get("retention.events_days")).toBe(3);
    expect(store.resolve().retention.eventsDays).toBe(3);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).retention.eventsDays).toBe(3);
    store.set("retention.events_days", "0");
    expect(store.get("retention.events_days")).toBe(0);
    for (const raw of ["-1", "1.5"]) {
      expect(() => store.set("retention.events_days", raw)).toThrow();
    }
  });

  it("retention.exec_run_events_days: a setting saved as 1e21 days reads back from the file as saved, never as the 30-day default", () => {
    new ConfigStore(configPath).set("retention.exec_run_events_days", "1000000000000000000000");
    expect(new ConfigStore(configPath).resolveWithSource("retention.exec_run_events_days")).toMatchObject({ value: 1e21, source: "file" });
  });

  it("retention.send_log_text_days: a setting saved as 1e21 days reads back from the file as saved, never as the 90-day default", () => {
    new ConfigStore(configPath).set("retention.send_log_text_days", "1000000000000000000000");
    expect(JSON.parse(readFileSync(configPath, "utf-8")).retention.sendLogTextDays).toBe(1e21);
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("retention.send_log_text_days")).toMatchObject({ value: 1e21, source: "file" });
    expect(store.resolve().retention.sendLogTextDays).toBe(1e21);
  });

  // OPR.0.3.4.9 — CLI config resolve shape + malformed write rejection.
  it("resolve().snapshots.periodic returns defaults", () => {
    const store = new ConfigStore(configPath);
    const config = store.resolve();
    expect(config.snapshots.periodic.enabled).toBe(true);
    expect(config.snapshots.periodic.intervalSeconds).toBe(300);
    expect(config.snapshots.periodic.retentionKeep).toBe(10);
  });

  it("resolve().snapshots.periodic respects typed file writes", () => {
    const store = new ConfigStore(configPath);
    store.set("snapshots.periodic.enabled", "false");
    store.set("snapshots.periodic.interval_seconds", "120");
    store.set("snapshots.periodic.retention_keep", "2");
    const config = store.resolve();
    expect(config.snapshots.periodic.enabled).toBe(false);
    expect(config.snapshots.periodic.intervalSeconds).toBe(120);
    expect(config.snapshots.periodic.retentionKeep).toBe(2);
  });

  it("rejects malformed snapshots.periodic.interval_seconds (60abc, 60.5)", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("snapshots.periodic.interval_seconds", "60abc")).toThrow(/expected an integer/);
    expect(() => store.set("snapshots.periodic.interval_seconds", "60.5")).toThrow(/expected an integer/);
  });

  it("rejects malformed snapshots.periodic.retention_keep (1abc, 1.5)", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("snapshots.periodic.retention_keep", "1abc")).toThrow(/expected an integer/);
    expect(() => store.set("snapshots.periodic.retention_keep", "1.5")).toThrow(/expected an integer/);
  });

  it("rejects out-of-range snapshots.periodic.interval_seconds=30 and retention_keep=0", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("snapshots.periodic.interval_seconds", "30")).toThrow(/must be >= 60/);
    expect(() => store.set("snapshots.periodic.retention_keep", "0")).toThrow(/must be >= 1/);
  });

  it("workspace.operator_seat_name roundtrip — default is unset for registry discovery; set → resolve reflects override", () => {
    const store = new ConfigStore(configPath);
    const before = store.resolve();
    // Default cascade derives from OS username at resolve() time.
    expect(before.workspace.operatorSeatName).toBe("");

    store.set("workspace.operator_seat_name", "operator-test@kernel");
    const after = store.resolve();
    expect(after.workspace.operatorSeatName).toBe("operator-test@kernel");

    store.reset("workspace.operator_seat_name");
    const reset = store.resolve();
    expect(reset.workspace.operatorSeatName).toBe("");
  });

  it("workspace.operator_seat_name env override beats file-stored value", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.operator_seat_name", "operator-file@kernel");
    process.env.OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME = "operator-env@kernel";
    try {
      const resolved = store.resolve();
      expect(resolved.workspace.operatorSeatName).toBe("operator-env@kernel");
    } finally {
      delete process.env.OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME;
    }
  });

  it("transcripts.lines + transcripts.poll_interval_seconds roundtrip — set → resolve reflects file-stored values for daemon launch projection", () => {
    const store = new ConfigStore(configPath);
    // Defaults BEFORE set.
    const before = store.resolve();
    expect(before.transcripts.lines).toBe(1000);
    expect(before.transcripts.pollIntervalSeconds).toBe(2);

    store.set("transcripts.lines", "500");
    store.set("transcripts.poll_interval_seconds", "5");

    const after = store.resolve();
    expect(after.transcripts.lines).toBe(500);
    expect(after.transcripts.pollIntervalSeconds).toBe(5);
  });

  it("legacy 5-key behavior preserved: get/set/reset still work", () => {
    const store = new ConfigStore(configPath);
    store.set("daemon.port", "9999");
    expect(store.get("daemon.port")).toBe(9999);
    store.set("transcripts.enabled", "false");
    expect(store.get("transcripts.enabled")).toBe(false);
    store.reset("daemon.port");
    expect(store.get("daemon.port")).toBe(7433);
  });

  it("workspace.root default is <OPENRIG_HOME>/workspace; per-subdir defaults derive from it", () => {
    const store = new ConfigStore(configPath);
    const cfg = store.resolve();
    expect(cfg.workspace.root).toBe(join(HOISTED_HOME, "workspace"));
    expect(cfg.workspace.slicesRoot).toBe(join(cfg.workspace.root, "missions"));
    expect(cfg.workspace.steeringPath).toBe(join(cfg.workspace.root, "STEERING.md"));
    expect(cfg.workspace.specsRoot).toBe(join(cfg.workspace.root, "specs"));
    expect(cfg.workspace.projectsRoot).toBe(join(cfg.workspace.root, "projects"));
    expect(cfg.workspace.catalogPath).toBe(join(cfg.workspace.root, "workspace.yaml"));
    expect(cfg.skills.root).toBe(join(HOISTED_HOME, "skills"));
    expect(cfg.files.allowlist).toBe(`workspace:${cfg.workspace.root}`);
    expect(cfg.progress.scanRoots).toBe(`workspace:${cfg.workspace.root}`);
  });

  it("setting workspace.root cascades into per-subdir defaults", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", "/custom/ws");
    const cfg = store.resolve();
    expect(cfg.workspace.root).toBe("/custom/ws");
    expect(cfg.workspace.slicesRoot).toBe("/custom/ws/missions");
    expect(cfg.workspace.steeringPath).toBe("/custom/ws/STEERING.md");
    expect(cfg.workspace.projectsRoot).toBe("/custom/ws/projects");
    expect(cfg.workspace.catalogPath).toBe("/custom/ws/workspace.yaml");
    expect(cfg.files.allowlist).toBe("workspace:/custom/ws");
    expect(cfg.progress.scanRoots).toBe("workspace:/custom/ws");
  });

  it("treats persisted legacy workspace defaults as default-derived values", () => {
    writeFileSync(configPath, JSON.stringify({
      workspace: {
        root: "/custom/ws",
        slicesRoot: "/custom/ws/slices",
        steeringPath: "/custom/ws/steering/STEERING.md",
      },
    }));
    const store = new ConfigStore(configPath);
    const slices = store.resolveWithSource("workspace.slices_root");
    const steering = store.resolveWithSource("workspace.steering_path");
    expect(slices).toMatchObject({ value: "/custom/ws/missions", source: "default" });
    expect(steering).toMatchObject({ value: "/custom/ws/STEERING.md", source: "default" });
  });

  it("per-subdir override beats workspace.root cascade", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", "/ws");
    store.set("workspace.slices_root", "/custom/slices");
    const cfg = store.resolve();
    // workspace.root cascade applies to OTHER subdirs:
    expect(cfg.workspace.projectsRoot).toBe("/ws/projects");
    expect(cfg.workspace.catalogPath).toBe("/ws/workspace.yaml");
    // per-subdir override wins:
    expect(cfg.workspace.slicesRoot).toBe("/custom/slices");
  });

  it("env > file > default for new keys", () => {
    const store = new ConfigStore(configPath);
    // No file → default
    expect(store.resolveWithSource("workspace.slices_root").source).toBe("default");

    // File set → file source
    store.set("workspace.slices_root", "/from/file");
    expect(store.resolveWithSource("workspace.slices_root").value).toBe("/from/file");
    expect(store.resolveWithSource("workspace.slices_root").source).toBe("file");

    // Env set → env source
    process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = "/from/env";
    try {
      const r = store.resolveWithSource("workspace.slices_root");
      expect(r.value).toBe("/from/env");
      expect(r.source).toBe("env");
    } finally {
      delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    }
  });

  it("UEP env-var graduation: OPENRIG_FILES_ALLOWLIST is the env override for files.allowlist", () => {
    const store = new ConfigStore(configPath);
    process.env["OPENRIG_FILES_ALLOWLIST"] = "ws:/Users/me,docs:/var/docs";
    try {
      const r = store.resolveWithSource("files.allowlist");
      expect(r.value).toBe("ws:/Users/me,docs:/var/docs");
      expect(r.source).toBe("env");
    } finally {
      delete process.env["OPENRIG_FILES_ALLOWLIST"];
    }
  });

  it("UEP env-var graduation: OPENRIG_PROGRESS_SCAN_ROOTS is the env override for progress.scan_roots", () => {
    const store = new ConfigStore(configPath);
    process.env["OPENRIG_PROGRESS_SCAN_ROOTS"] = "main:/code/main";
    try {
      const r = store.resolveWithSource("progress.scan_roots");
      expect(r.value).toBe("main:/code/main");
      expect(r.source).toBe("env");
    } finally {
      delete process.env["OPENRIG_PROGRESS_SCAN_ROOTS"];
    }
  });

  it("project roots and catalog default under workspace.root and support env overrides", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", "/custom/ws");
    expect(store.resolve().workspace.projectsRoot).toBe("/custom/ws/projects");
    expect(store.resolve().workspace.catalogPath).toBe("/custom/ws/workspace.yaml");

    store.set("workspace.projects_root", "/configured/projects");
    store.set("workspace.catalog_path", "/configured/workspace.yaml");
    expect(store.resolveWithSource("workspace.projects_root")).toMatchObject({ value: "/configured/projects", source: "file" });
    expect(store.resolveWithSource("workspace.catalog_path")).toMatchObject({ value: "/configured/workspace.yaml", source: "file" });

    process.env["OPENRIG_WORKSPACE_PROJECTS_ROOT"] = "/project/worlds";
    process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = "/catalog/workspace.yaml";
    try {
      expect(store.resolveWithSource("workspace.projects_root")).toMatchObject({
        value: "/project/worlds",
        source: "env",
      });
      expect(store.resolveWithSource("workspace.catalog_path")).toMatchObject({
        value: "/catalog/workspace.yaml",
        source: "env",
      });
    } finally {
      delete process.env["OPENRIG_WORKSPACE_PROJECTS_ROOT"];
      delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    }
  });

  it("set rejects unknown keys with hint listing valid keys", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("workspace.bogus", "x")).toThrow(/Unknown config key/);
    expect(() => store.set("workspace.bogus", "x")).toThrow(/workspace\.root/);
  });

  it("get rejects unknown keys", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.get("nope.doesnt.exist")).toThrow(/Unknown config key/);
  });

  it("reset(key) clears just one key; reset() deletes whole file", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", "/ws");
    store.set("workspace.slices_root", "/ws/slices-custom");
    store.reset("workspace.slices_root");
    expect(store.resolveWithSource("workspace.slices_root").source).toBe("default");
    expect(store.resolveWithSource("workspace.root").source).toBe("file");

    store.reset();
    expect(existsSync(configPath)).toBe(false);
  });

  it("reset(key) removes a section it leaves empty", () => {
    const store = new ConfigStore(configPath);
    store.set("transport.local_user_guard", "true");
    store.reset("transport.local_user_guard");
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw.transport).toBeUndefined();
  });

  it("reset(key) keeps the section when a sibling key remains", () => {
    const store = new ConfigStore(configPath);
    store.set("transport.local_user_guard", "true");
    store.set("transport.verify_input_box", "true");
    store.reset("transport.local_user_guard");
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw.transport).toEqual({ verifyInputBox: true });
  });

  it("reset(key) leaves unrelated unknown keys elsewhere in the file alone", () => {
    const store = new ConfigStore(configPath);
    store.set("transport.local_user_guard", "true");
    const raw1 = JSON.parse(readFileSync(configPath, "utf8"));
    raw1.someOtherTool = { leaveMeAlone: true };
    writeFileSync(configPath, JSON.stringify(raw1, null, 2) + "\n");
    store.reset("transport.local_user_guard");
    const raw2 = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw2.someOtherTool).toEqual({ leaveMeAlone: true });
    expect(raw2.transport).toBeUndefined();
  });

  it("reset(key) leaves a pre-existing unrelated empty object alone", () => {
    const store = new ConfigStore(configPath);
    store.set("transport.local_user_guard", "true");
    const raw1 = JSON.parse(readFileSync(configPath, "utf8"));
    raw1.unrelatedEmptySection = {};
    writeFileSync(configPath, JSON.stringify(raw1, null, 2) + "\n");
    store.reset("transport.local_user_guard");
    const raw2 = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw2.unrelatedEmptySection).toEqual({});
    expect(raw2.transport).toBeUndefined();
  });

  it("resolveAllWithSource returns every valid key with source + default", () => {
    const store = new ConfigStore(configPath);
    const all = store.resolveAllWithSource();
    for (const key of VALID_KEYS) {
      expect(all[key]).toBeDefined();
      expect(all[key].source).toBeDefined();
    }
  });

  it("default onboarding pack is on and can be disabled", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("onboarding.default_pack.enabled"))
      .toMatchObject({ value: true, source: "default", defaultValue: true });
    expect(store.resolve().onboarding.defaultPack.enabled).toBe(true);

    store.set("onboarding.default_pack.enabled", "false");
    expect(store.resolveWithSource("onboarding.default_pack.enabled"))
      .toMatchObject({ value: false, source: "file", defaultValue: true });
    expect(store.resolve().onboarding.defaultPack.enabled).toBe(false);
  });

  it("malformed config.json throws with reset hint (preserves legacy behavior)", () => {
    writeFileSync(configPath, "{not-json");
    const store = new ConfigStore(configPath);
    expect(() => store.resolve()).toThrow(/malformed/i);
    expect(() => store.resolve()).toThrow(/reset/i);
  });

  // --- Preview Terminal v0 (PL-018) keys ---
  it("ui.preview.refresh_interval_seconds defaults to 3", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("ui.preview.refresh_interval_seconds")).toBe(3);
  });

  it("ui.preview.max_pins defaults to 4", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("ui.preview.max_pins")).toBe(4);
  });

  it("ui.preview.default_lines defaults to 50", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("ui.preview.default_lines")).toBe(50);
  });

  it("ui.topology_remote_seats defaults off and accepts a boolean", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("ui.topology_remote_seats")).toBe(false);
    store.set("ui.topology_remote_seats", "true");
    expect(store.get("ui.topology_remote_seats")).toBe(true);
  });

  it("ui.preview.* keys coerce numeric values from set", () => {
    const store = new ConfigStore(configPath);
    store.set("ui.preview.refresh_interval_seconds", "5");
    store.set("ui.preview.max_pins", "2");
    store.set("ui.preview.default_lines", "100");
    expect(store.get("ui.preview.refresh_interval_seconds")).toBe(5);
    expect(store.get("ui.preview.max_pins")).toBe(2);
    expect(store.get("ui.preview.default_lines")).toBe(100);
  });

  it("ui.preview.* keys reject non-numeric values", () => {
    const store = new ConfigStore(configPath);
    expect(() => store.set("ui.preview.refresh_interval_seconds", "soon")).toThrow(/expected a number/);
  });

  // Both keys below were resolved by the daemon store and served by `GET /api/config`,
  // while `rig config get|set` rejected them as "Unknown config key". Their siblings in
  // the same families — every other ui.* and retention.* key — were already settable, so
  // this was drift between the two lockstep lists, not a deliberate CLI-only subset.
  it("ui.terminal.max_live_terminals is settable, numeric and a positive integer", () => {
    const store = new ConfigStore(configPath);
    store.set("ui.terminal.max_live_terminals", "3");
    expect(store.get("ui.terminal.max_live_terminals")).toBe(3);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).ui.terminal.maxLiveTerminals).toBe(3);
    for (const raw of ["0", "-1", "2.5", "2abc"]) {
      expect(() => store.set("ui.terminal.max_live_terminals", raw), `must reject ${raw}`).toThrow();
    }
  });

  it("retention.usage_samples_days defaults to 14 and keeps an integer >= 1", () => {
    const store = new ConfigStore(configPath);
    expect(store.resolveWithSource("retention.usage_samples_days"))
      .toMatchObject({ value: 14, source: "default", defaultValue: 14 });
    store.set("retention.usage_samples_days", "30");
    expect(store.get("retention.usage_samples_days")).toBe(30);
    for (const raw of ["0", "-1", "1.5"]) {
      expect(() => store.set("retention.usage_samples_days", raw), `must reject ${raw}`).toThrow();
    }
  });

  it("both recovered keys honour their OPENRIG_* environment override", () => {
    const store = new ConfigStore(configPath);
    process.env.OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS = "7";
    process.env.OPENRIG_RETENTION_USAGE_SAMPLES_DAYS = "9";
    try {
      expect(store.resolveWithSource("ui.terminal.max_live_terminals")).toMatchObject({ value: 7, source: "env" });
      expect(store.resolveWithSource("retention.usage_samples_days")).toMatchObject({ value: 9, source: "env" });
    } finally {
      delete process.env.OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS;
      delete process.env.OPENRIG_RETENTION_USAGE_SAMPLES_DAYS;
    }
  });

  // Constraint gap (Slice 27 residue): daemon.port had no KEY_CONSTRAINTS
  // entry, so `rig config set daemon.port 99999` stored 99999 and the next
  // daemon start died with a raw ERR_SOCKET_BAD_PORT from serve(). The
  // contract: refuse only ports that cannot be bound, checked on the value
  // the runtime consumes (the same parseInt the boot path runs), never
  // against a stricter input format than today's.
  it("daemon.port refuses ports that cannot be bound; 0 and 65535 stay legal", () => {
    const store = new ConfigStore(configPath);
    for (const raw of ["-1", "65536", "99999"]) {
      expect(() => store.set("daemon.port", raw), `daemon.port must reject ${raw}`)
        .toThrow(/integer in \[0, 65535\]/);
    }
    store.set("daemon.port", "0");
    expect(store.get("daemon.port")).toBe(0);
    store.set("daemon.port", "65535");
    expect(store.get("daemon.port")).toBe(65535);
  });

  it("daemon.port keeps resolving every input form that resolves today", () => {
    const store = new ConfigStore(configPath);
    for (const [raw, expected] of [
      ["7433abc", 7433],
      ["7433.5", 7433],
      ["+7433", 7433],
      ["1e4", 1],
      ["0x1D11", 0],
    ] as const) {
      store.set("daemon.port", raw);
      expect(store.get("daemon.port"), `${raw} must keep resolving to ${expected}`).toBe(expected);
    }
  });

  it("unusable daemon.port in config.json falls back to the default instead of crashing the daemon at boot", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      writeFileSync(configPath, JSON.stringify({ daemon: { port: 99999 } }));
      const store = new ConfigStore(configPath);
      expect(store.get("daemon.port")).toBe(7433);
      const warns = stderrSpy.mock.calls.map((c) => String(c[0]));
      expect(warns.some((w) => w.includes("file value for daemon.port rejected"))).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("a quoted in-range port in config.json keeps its port, and the CLI target and daemon bind agree", () => {
    writeFileSync(configPath, JSON.stringify({ daemon: { port: "7434" } }));
    const store = new ConfigStore(configPath);
    // Used as-is, exactly as before this constraint existed: the CLI's
    // target stays "7434" and the daemon binds parseInt of the same value.
    expect(store.get("daemon.port")).toBe("7434");
    expect(Number.parseInt(String(store.get("daemon.port")), 10)).toBe(7434);
    expect(store.resolve().daemon.port).toBe("7434");
  });

  it("OPENRIG_UI_PREVIEW_* env vars override file values", () => {
    const store = new ConfigStore(configPath);
    store.set("ui.preview.refresh_interval_seconds", "5");
    process.env["OPENRIG_UI_PREVIEW_REFRESH_INTERVAL_SECONDS"] = "10";
    try {
      const r = store.resolveWithSource("ui.preview.refresh_interval_seconds");
      expect(r.value).toBe(10);
      expect(r.source).toBe("env");
    } finally {
      delete process.env["OPENRIG_UI_PREVIEW_REFRESH_INTERVAL_SECONDS"];
    }
  });

  it("recovery provider auth env allowlist defaults empty and supports env override", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("recovery.provider_auth_env_allowlist")).toBe("");
    store.set("recovery.provider_auth_env_allowlist", "ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN");
    expect(store.resolve().recovery.providerAuthEnvAllowlist).toBe("ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN");

    process.env["OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST"] = "OPENAI_API_KEY";
    try {
      const r = store.resolveWithSource("recovery.provider_auth_env_allowlist");
      expect(r.value).toBe("OPENAI_API_KEY");
      expect(r.source).toBe("env");
    } finally {
      delete process.env["OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST"];
    }
  });

  it("RiggedConfig.ui.preview shape exposed", () => {
    const store = new ConfigStore(configPath);
    const cfg = store.resolve();
    expect(cfg.ui.preview.refreshIntervalSeconds).toBe(3);
    expect(cfg.ui.preview.maxPins).toBe(4);
    expect(cfg.ui.preview.defaultLines).toBe(50);
  });

  it("RiggedConfig carries both recovered settings, saved values included", () => {
    const store = new ConfigStore(configPath);
    const defaults = store.resolve();
    expect(defaults.ui.terminal.maxLiveTerminals).toBe(2);
    expect(defaults.retention.usageSamplesDays).toBe(14);
    store.set("ui.terminal.max_live_terminals", "5");
    store.set("retention.usage_samples_days", "21");
    const saved = store.resolve();
    expect(saved.ui.terminal.maxLiveTerminals).toBe(5);
    expect(saved.retention.usageSamplesDays).toBe(21);
    // `rig config --json` prints exactly this object, so a saved value reaches the
    // structured output and not only `rig config get`.
    expect(JSON.parse(JSON.stringify(saved))).toMatchObject({
      ui: { terminal: { maxLiveTerminals: 5 } },
      retention: { usageSamplesDays: 21 },
    });
  });

  it("recovery.auto_drive_provider_prompts defaults false and coerces booleans", () => {
    const store = new ConfigStore(configPath);
    expect(store.get("recovery.auto_drive_provider_prompts")).toBe(false);
    store.set("recovery.auto_drive_provider_prompts", "true");
    expect(store.get("recovery.auto_drive_provider_prompts")).toBe(true);
    expect(store.resolve().recovery.autoDriveProviderPrompts).toBe(true);
  });

  // Slice 27 BLOCKING-FIX-2 — env override + file value validation.
  // Bypass-prevention at the RESOLVE path: an env override like
  // OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT=80abc previously
  // parseInt-coerced to 80 and shipped through resolveOne as a "valid"
  // env-sourced value. With BLOCKING-FIX-2 the env resolution validates;
  // bad env drops the override (falls to file/default) and warns on stderr.
  describe("BLOCKING-FIX-2: env + file source validation", () => {
    const reject = ["0", "101", "-1", "80abc", "80.5", "NaN", "Infinity"];

    for (const raw of reject) {
      it(`env=${JSON.stringify(raw)} → resolve returns default 80; warning emitted`, () => {
        process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"] = raw;
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
          const store = new ConfigStore(configPath);
          const resolved = store.resolve();
          expect(resolved.policies.claudeCompaction.thresholdPercent).toBe(80);
          const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
          expect(calls.some((c) => c.includes("env override for policies.claude_compaction.threshold_percent rejected"))).toBe(true);
        } finally {
          stderrSpy.mockRestore();
          delete process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"];
        }
      });
    }

    it("discriminator: env=80abc (rejected, source falls to default, warning) vs env=80 (accepted, source=env, no warning)", () => {
      // Case A: rejected → source=default, warning emitted
      process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"] = "80abc";
      let stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const a = new ConfigStore(configPath).resolveWithSource("policies.claude_compaction.threshold_percent");
        expect(a.value).toBe(80);
        expect(a.source).toBe("default");
        const warns = stderrSpy.mock.calls
          .map((c) => String(c[0]))
          .filter((c) => c.includes("env override for policies.claude_compaction.threshold_percent rejected"));
        expect(warns.length).toBe(1);
      } finally {
        stderrSpy.mockRestore();
        delete process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"];
      }

      // Case B: accepted → SAME numeric value (80) but source=env, NO warning
      process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"] = "80";
      stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const b = new ConfigStore(configPath).resolveWithSource("policies.claude_compaction.threshold_percent");
        expect(b.value).toBe(80);
        expect(b.source).toBe("env");
        const warns = stderrSpy.mock.calls
          .map((c) => String(c[0]))
          .filter((c) => c.includes("rejected"));
        expect(warns.length).toBe(0);
      } finally {
        stderrSpy.mockRestore();
        delete process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"];
      }
    });

    const fileReject: Array<{ name: string; written: unknown }> = [
      { name: "0", written: 0 },
      { name: "101", written: 101 },
      { name: "-1", written: -1 },
      { name: "80.5 (JSON non-integer)", written: 80.5 },
      { name: '"80abc" (JSON string)', written: "80abc" },
    ];

    for (const { name, written } of fileReject) {
      it(`file thresholdPercent=${name} → resolve returns default 80; warning emitted`, () => {
        writeFileSync(configPath, JSON.stringify({
          policies: { claudeCompaction: { thresholdPercent: written } },
        }));
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
          const resolved = new ConfigStore(configPath).resolve();
          expect(resolved.policies.claudeCompaction.thresholdPercent).toBe(80);
          const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
          expect(calls.some((c) => c.includes("file value for policies.claude_compaction.threshold_percent rejected"))).toBe(true);
        } finally {
          stderrSpy.mockRestore();
        }
      });
    }
  });

  // Slice 27 BLOCKING-FIX — strict accept/reject matrix for
  // policies.claude_compaction.threshold_percent. The contract is
  // integer in [1, 100]. parseInt's permissive coercion would otherwise
  // accept "80abc" → 80, "80.5" → 80, and even 0 / 101 / -1 which would
  // break the trigger's safety contract (0 = compact every tick).
  describe("policies.claude_compaction.threshold_percent strict validation matrix", () => {
    const accept = ["1", "2", "50", "80", "99", "100"];
    const reject: Array<{ raw: string; reason: RegExp }> = [
      { raw: "0", reason: /must be in \[1, 100\]/ },
      { raw: "101", reason: /must be in \[1, 100\]/ },
      { raw: "-1", reason: /must be in \[1, 100\]/ },
      { raw: "80abc", reason: /expected an integer/ },
      { raw: "abc80", reason: /expected a number|expected an integer/ },
      { raw: "80.5", reason: /expected an integer/ },
      { raw: "", reason: /expected a number|expected an integer/ },
      { raw: " ", reason: /expected a number|expected an integer/ },
      { raw: "NaN", reason: /expected a number|expected an integer/ },
      { raw: "Infinity", reason: /expected a number|expected an integer/ },
    ];

    for (const value of accept) {
      it(`accepts ${JSON.stringify(value)}`, () => {
        const store = new ConfigStore(configPath);
        expect(() => store.set("policies.claude_compaction.threshold_percent", value)).not.toThrow();
        expect(store.get("policies.claude_compaction.threshold_percent")).toBe(Number(value));
      });
    }

    for (const { raw, reason } of reject) {
      it(`rejects ${JSON.stringify(raw)}`, () => {
        const store = new ConfigStore(configPath);
        expect(() => store.set("policies.claude_compaction.threshold_percent", raw)).toThrow(reason);
      });
    }
  });
});

describe("parseNamedPairs", () => {
  it("returns empty array for empty/whitespace input", () => {
    expect(parseNamedPairs("")).toEqual([]);
    expect(parseNamedPairs("   ")).toEqual([]);
  });

  it("splits comma-separated name:path pairs", () => {
    const out = parseNamedPairs("ws:/abs/path,docs:/var/docs");
    expect(out).toEqual([
      { name: "ws", path: "/abs/path" },
      { name: "docs", path: "/var/docs" },
    ]);
  });

  it("skips entries without a colon", () => {
    expect(parseNamedPairs("just-name,ws:/path")).toEqual([{ name: "ws", path: "/path" }]);
  });

  it("trims whitespace around each pair + name + path", () => {
    expect(parseNamedPairs(" ws : /abs/path , docs:/var/docs ")).toEqual([
      { name: "ws", path: "/abs/path" },
      { name: "docs", path: "/var/docs" },
    ]);
  });

  it("dedupes by name (last wins)", () => {
    expect(parseNamedPairs("ws:/old,ws:/new")).toEqual([{ name: "ws", path: "/new" }]);
  });
});

describe("deriveWorkspaceDefault", () => {
  it("returns canonical subpaths under workspace root", () => {
    expect(deriveWorkspaceDefault("workspace.slices_root", "/ws")).toBe("/ws/missions");
    expect(deriveWorkspaceDefault("workspace.steering_path", "/ws")).toBe("/ws/STEERING.md");
    expect(deriveWorkspaceDefault("workspace.specs_root", "/ws")).toBe("/ws/specs");
    expect(deriveWorkspaceDefault("workspace.projects_root", "/ws")).toBe("/ws/projects");
    expect(deriveWorkspaceDefault("workspace.catalog_path", "/ws")).toBe("/ws/workspace.yaml");
  });
});

describe("init-workspace runner", () => {
  let tmpDir: string;
  let configPath: string;
  let workspaceRoot: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "init-workspace-"));
    configPath = join(tmpDir, "config.json");
    workspaceRoot = join(tmpDir, "workspace");
    restoreEnv = clearEnv();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it("--dry-run reports what would be created without writing anything", () => {
    const result = runInitWorkspace({ dryRun: true, root: workspaceRoot, configPath });
    expect(result.dryRun).toBe(true);
    expect(result.subdirs.map((s) => s.name)).toEqual(["missions", "exhaust"]);
    expect(result.files.map((file) => file.relPath)).toEqual([
      "SPEC.md",
      "project.yaml",
      "workspace.yaml",
      ".gitignore",
    ]);
    expect(existsSync(workspaceRoot)).toBe(false);
  });

  it("command --json emits parseable JSON for agent setup flows", async () => {
    const cmd = initWorkspaceCommand(configPath);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => { logs.push(String(msg)); };
    try {
      await cmd.parseAsync(["node", "init-workspace", "--root", workspaceRoot, "--dry-run", "--json"]);
    } finally {
      console.log = origLog;
    }

    const parsed = JSON.parse(logs.join("\n")) as { root: string; dryRun: boolean; subdirs: Array<{ name: string }> };
    expect(parsed.root).toBe(workspaceRoot);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.subdirs.map((s) => s.name)).toEqual(["missions", "exhaust"]);
  });

  it("rig-level --json emits parseable JSON for config init-workspace", async () => {
    const cmd = new Command("rig");
    cmd.exitOverride();
    cmd.option("--json", "emit machine-readable JSON");
    cmd.addCommand(configCommand(configPath));

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => { logs.push(String(msg)); };
    try {
      await cmd.parseAsync([
        "node",
        "rig",
        "--json",
        "config",
        "init-workspace",
        "--root",
        workspaceRoot,
        "--dry-run",
      ]);
    } finally {
      console.log = origLog;
    }

    const parsed = JSON.parse(logs.join("\n")) as { root: string; dryRun: boolean; subdirs: Array<{ name: string }> };
    expect(parsed.root).toBe(workspaceRoot);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.subdirs.map((s) => s.name)).toEqual(["missions", "exhaust"]);
  });

  it("creates exactly the canonical six-item project-workspace scaffold", () => {
    const result = runInitWorkspace({ root: workspaceRoot, configPath });
    expect(result.dryRun).toBe(false);
    expect(existsSync(workspaceRoot)).toBe(true);
    for (const sub of ["missions", "exhaust"]) {
      expect(existsSync(join(workspaceRoot, sub))).toBe(true);
    }
    const projectSpec = readFileSync(join(workspaceRoot, "SPEC.md"), "utf-8");
    expect(projectSpec).toContain("intent:");
    expect(projectSpec).toContain("# Project");
    expect(parseYaml(readFileSync(join(workspaceRoot, "project.yaml"), "utf-8"))).toMatchObject({
      schema: "openrig.project/v0alpha1",
      kind: "project",
      install: { intent: "SPEC.md", context: [], skills: [] },
      missions: { root: "missions" },
    });
    expect(parseYaml(readFileSync(join(workspaceRoot, "workspace.yaml"), "utf-8"))).toEqual({
      schema: "openrig.workspace/v0alpha1",
      projects: [{ id: "default", root: "." }],
    });
    expect(readFileSync(join(workspaceRoot, ".gitignore"), "utf-8")).toContain("/exhaust/");
    expect(result.subdirs).toHaveLength(2);
    expect(result.files).toHaveLength(4);
    for (const retired of ["README.md", "STEERING.md", "artifacts", "evidence", "progress", "field-notes", "specs", "dogfood-evidence", "skills", "context", "state"]) {
      expect(existsSync(join(workspaceRoot, retired))).toBe(false);
    }
  });

  it("does not backfill or alter existing mission content", () => {
    const sliceDir = join(workspaceRoot, "missions", "getting-started", "slices", "first-conveyor-run");
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(sliceDir, "README.md"), "operator pre-existing slice", "utf-8");

    const result = runInitWorkspace({ root: workspaceRoot, configPath });
    expect(result.files.some((file) => file.relPath.startsWith("missions/"))).toBe(false);
    expect(readFileSync(join(sliceDir, "README.md"), "utf-8")).toBe("operator pre-existing slice");
    expect(existsSync(join(sliceDir, "PROOF.md"))).toBe(false);
  });

  it("adds missing canonical roots beside unrelated existing workspace dirt", () => {
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, "operator-note.md"), "operator pre-existing content", "utf-8");

    const result = runInitWorkspace({ root: workspaceRoot, configPath });
    expect(result.rootCreated).toBe(false);
    expect(result.files.every((file) => file.created)).toBe(true);
    expect(readFileSync(join(workspaceRoot, "operator-note.md"), "utf-8")).toBe("operator pre-existing content");
  });

  it("is idempotent: running twice without --force is a no-op for existing files", () => {
    runInitWorkspace({ root: workspaceRoot, configPath });
    const authoredFiles = new Map([
      ["SPEC.md", "operator-edited project spec"],
      ["project.yaml", "operator-edited project manifest"],
      ["workspace.yaml", "operator-edited project catalog"],
      [".gitignore", "operator-edited ignore rules"],
    ]);
    for (const [relPath, content] of authoredFiles) {
      writeFileSync(join(workspaceRoot, relPath), content, "utf-8");
    }

    const second = runInitWorkspace({ root: workspaceRoot, configPath });
    for (const [relPath, content] of authoredFiles) {
      expect(second.files.find((f) => f.relPath === relPath)?.skipped).toBe("exists");
      expect(readFileSync(join(workspaceRoot, relPath), "utf-8")).toBe(content);
    }
  });

  it("the deprecated --force flag still preserves every existing file", () => {
    runInitWorkspace({ root: workspaceRoot, configPath });
    const operatorFile = join(workspaceRoot, "missions", "operator-note.md");
    writeFileSync(operatorFile, "my work", "utf-8");
    const operatorSpec = join(workspaceRoot, "SPEC.md");
    writeFileSync(operatorSpec, "edited", "utf-8");

    const result = runInitWorkspace({ root: workspaceRoot, force: true, configPath });
    expect(existsSync(operatorFile)).toBe(true);
    expect(readFileSync(operatorFile, "utf-8")).toBe("my work");
    expect(readFileSync(operatorSpec, "utf-8")).toBe("edited");
    expect(result.files.every((file) => file.skipped === "exists")).toBe(true);
  });

  it("--root override beats configured workspace.root", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", "/should/not/be/used");
    const result = runInitWorkspace({ root: workspaceRoot, configPath });
    expect(result.root).toBe(workspaceRoot);
    expect(existsSync(workspaceRoot)).toBe(true);
  });

  it("reads workspace.root from settings when --root is not given", () => {
    const store = new ConfigStore(configPath);
    store.set("workspace.root", workspaceRoot);
    const result = runInitWorkspace({ configPath });
    expect(result.root).toBe(workspaceRoot);
    expect(existsSync(workspaceRoot)).toBe(true);
  });
});

// GHOST-STAGE (d) — the CLI `rig config set` write-target must be the CANONICAL config the DAEMON
// reads (getOpenRigHome/config.json), never the existence-based legacy ~/.rigged sidecar. The
// operator hit config-set-success-without-persist: the setter wrote the sidecar, the daemon read
// canonical, so `disabled` never took. RED provenance: on a host WITH a legacy ~/.rigged/config.json
// the OLD getCompatibleOpenRigPath returns that real-home sidecar while OPENRIG_HOME points at the
// canonical home — so `configPath` diverges and this pin RED-fails. (A host-independent RED needs
// os.homedir() mocking — harness note.)
describe("ConfigStore — GHOST-STAGE (d): write-canonical + verify-readback", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedPort: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cfg-d-home-"));
    savedHome = process.env["OPENRIG_HOME"];
    savedPort = process.env["OPENRIG_PORT"];
    delete process.env["OPENRIG_PORT"];
    process.env["OPENRIG_HOME"] = home; // the canonical home the daemon resolves
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
    if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
    else process.env["OPENRIG_PORT"] = savedPort;
    rmSync(home, { recursive: true, force: true });
  });

  it("a DEFAULT store writes to <OPENRIG_HOME>/config.json (where the daemon reads), not a legacy sidecar", () => {
    const store = new ConfigStore(); // no explicit path -> getDefaultOpenRigPath (the fix)
    const canonical = join(home, "config.json");
    expect(store.configPath).toBe(canonical); // writes EXACTLY where the daemon reads (the write-target fix)
    store.set("policies.claude_compaction.enabled", "false");
    // read it back the way the DAEMON does — via the canonical path — proving the write reached it
    const daemonSees = JSON.parse(readFileSync(canonical, "utf-8")) as { policies?: { claudeCompaction?: { enabled?: boolean } } };
    expect(daemonSees.policies?.claudeCompaction?.enabled).toBe(false);
  });

  it("verify-readback round-trips: a set() value is read back from the same file (no phantom success)", () => {
    const store = new ConfigStore();
    store.set("daemon.port", "9191");
    expect(store.get("daemon.port")).toBe(9191);
    expect((JSON.parse(readFileSync(join(home, "config.json"), "utf-8")) as { daemon?: { port?: number } }).daemon?.port).toBe(9191);
  });
});


describe("compaction preparation root", () => {
  let tmpDir: string, configPath: string;
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = clearEnv();
    tmpDir = mkdtempSync(join(tmpdir(), "preparation-root-settings-"));
    configPath = join(tmpDir, "config.json");
  });
  afterEach(() => { restoreEnv(); rmSync(tmpDir, { recursive: true, force: true }); });
  const key = "policies.claude_compaction.preparation_root";
  it("resolves file/env overrides consistently and resets to workspace-first preparation", () => {
    const store = new ConfigStore(configPath);
    const root = join(tmpDir, "maps with spaces");
    expect(store.resolve().policies.claudeCompaction.preparationRoot).toBe("");
    store.set(key, root);
    expect(store.resolveWithSource(key)).toMatchObject({ value: root, source: "file" });
    expect(new ConfigStore(configPath).resolve().policies.claudeCompaction.preparationRoot).toBe(root);
    process.env.OPENRIG_POLICIES_CLAUDE_COMPACTION_PREPARATION_ROOT = join(root, "override");
    try {
      expect(store.resolveWithSource(key)).toMatchObject({ value: join(root, "override"), source: "env" });
    } finally { delete process.env.OPENRIG_POLICIES_CLAUDE_COMPACTION_PREPARATION_ROOT; }
    store.reset(key);
    expect(store.resolve().policies.claudeCompaction.preparationRoot).toBe("");
    store.set(key, "");
    expect(store.resolve().policies.claudeCompaction.preparationRoot).toBe("");
  });
  it.each(["relative/maps", "~/maps", " /maps", "/maps\0invalid"])("rejects invalid root %j without replacing valid settings", (value) => {
    const store = new ConfigStore(configPath);
    const root = join(tmpDir, "maps");
    store.set(key, root);
    expect(() => store.set(key, value)).toThrow(/absolute path/);
    expect(store.resolve().policies.claudeCompaction.preparationRoot).toBe(root);
  });
});


describe("transport.retry_enabled normalization (#4169 review)", () => {
  it("reads a file-written string as its boolean meaning for resolveTransport", () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("OPENRIG_TRANSPORT_RETRY")) delete process.env[k];
    const dir = mkdtempSync(join(tmpdir(), "retry-enabled-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ transport: { retryEnabled: "false" } }));
    expect(new ConfigStore(configPath).resolveTransport().retryEnabled).toBe(false);

    writeFileSync(configPath, JSON.stringify({ transport: { retryEnabled: "true" } }));
    expect(new ConfigStore(configPath).resolveTransport().retryEnabled).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("daemon.allowed_hosts / daemon.allowed_origins (the browser boundary's saved allowlists)", () => {
  it("default empty; saved; a value the boundary would drop is refused; the env reads through as the source", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-allowed-"));
    // Both variables, so a value in the shell running the tests can't stand in for the saved one.
    const prev = { hosts: process.env.OPENRIG_ALLOWED_HOSTS, origins: process.env.OPENRIG_ALLOWED_ORIGINS };
    try {
      delete process.env.OPENRIG_ALLOWED_HOSTS;
      delete process.env.OPENRIG_ALLOWED_ORIGINS;
      const store = new ConfigStore(join(dir, "config.json"));
      expect(store.resolveWithSource("daemon.allowed_hosts")).toMatchObject({ value: "", source: "default" });
      store.set("daemon.allowed_hosts", "me.ts.net");
      expect(store.resolve().daemon.allowedHosts).toBe("me.ts.net");
      expect(() => store.set("daemon.allowed_hosts", "me.ts.net:8443")).toThrow(/isn't a host name/);
      store.set("daemon.allowed_origins", "https://me.ts.net");
      expect(store.resolve().daemon.allowedOrigins).toBe("https://me.ts.net");
      // URL parsing would repair the extra slash; the boundary reads the entry as written and ignores it. It saves as written, and
      // rig config set says the boundary ignores it (ignoredOriginEntries); a well-formed entry has nothing to say.
      store.set("daemon.allowed_origins", "https:///me.ts.net");
      expect(store.resolve().daemon.allowedOrigins).toBe("https:///me.ts.net");
      expect(ignoredOriginEntries("https:///me.ts.net, https://me.ts.net")).toEqual([
        `daemon.allowed_origins entry "https:///me.ts.net" is saved, but the browser origin check ignores it: write an origin as scheme://host[:port], e.g. https://me.ts.net`]);
      expect(ignoredOriginEntries("https://me.ts.net/, app://local, bare.example")).toEqual([]);
      store.set("daemon.allowed_origins", "https://me.ts.net/");
      expect(store.resolve().daemon.allowedOrigins).toBe("https://me.ts.net/");
      process.env.OPENRIG_ALLOWED_HOSTS = "env.ts.net";
      expect(store.resolveWithSource("daemon.allowed_hosts")).toMatchObject({ value: "env.ts.net", source: "env" });
    } finally {
      if (prev.hosts === undefined) delete process.env.OPENRIG_ALLOWED_HOSTS; else process.env.OPENRIG_ALLOWED_HOSTS = prev.hosts;
      if (prev.origins === undefined) delete process.env.OPENRIG_ALLOWED_ORIGINS; else process.env.OPENRIG_ALLOWED_ORIGINS = prev.origins;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
