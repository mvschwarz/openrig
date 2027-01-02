// User Settings v0 — daemon HTTP route tests.
//
// Pins the load-bearing behaviors of /api/config:
//   - GET /api/config returns all settings keys with source + default
//   - GET /api/config/:key returns one key
//   - POST /api/config/:key sets the value, persists to disk
//   - DELETE /api/config/:key reverts one key to default
//   - POST /api/config/init-workspace creates a repo-ready project workspace
//   - 503 when settingsStore is unavailable
//   - 400 on unknown keys / missing body

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { ConfigStore } from "../../cli/src/config-store.js";
import { configRoutes } from "../src/routes/config.js";

function clearEnv(): () => void {
  const keys = [
    "OPENRIG_PORT", "OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS", "OPENRIG_FILES_ALLOWLIST", "OPENRIG_PROGRESS_SCAN_ROOTS",
    "OPENRIG_WORKSPACE_ROOT", "OPENRIG_DOGFOOD_EVIDENCE_ROOT",
    "OPENRIG_WORKSPACE_PROJECTS_ROOT", "OPENRIG_WORKSPACE_CATALOG_PATH",
    "OPENRIG_CONTEXT_ROOT", "OPENRIG_CONTEXT_PACKS_ROOT",
    "OPENRIG_LAUNCH_NON_INTERRUPTIVE", "OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "OPENRIG_TMUX_SERVER", "OPENRIG_TERMINAL_MACOS_APP", "OPENRIG_RETENTION_RECAPS_KEEP",
    "OPENRIG_RETENTION_SEND_LOG_TEXT_DAYS",
    "OPENRIG_RETENTION_EXEC_RUN_EVENTS_DAYS",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_PREPARATION_ROOT",
    "OPENRIG_BUNDLE_SERVICES_ENABLED", "OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_INLINE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_FILE_PATH",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_MODE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_LIVE_CONVERSATION_MAX_DELAY_MINUTES",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  return () => {
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k]!;
      else delete process.env[k];
    }
  };
}

describe("config routes (User Settings v0)", () => {
  let tmpDir: string;
  let configPath: string;
  let store: SettingsStore;
  let restoreEnv: () => void;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "config-routes-"));
    configPath = join(tmpDir, "config.json");
    store = new SettingsStore(configPath);
    restoreEnv = clearEnv();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  function buildApp(): Hono {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("settingsStore" as never, store);
      await next();
    });
    app.route("/api/config", configRoutes());
    return app;
  }

  it("GET /api/config returns all settings keys with source + default", async () => {
    const app = buildApp();
    const res = await app.request("/api/config");
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: Record<string, { value: unknown; source: string }> };
    // 18 v0 keys + 2 Phase 4 (advisor/operator) + 5 Phase 5 (feed.subscriptions.*)
    // + 2 V1 pre-release Item 1 (transcripts.lines / transcripts.poll_interval_seconds)
    // + 1 plugin-primitive Phase 3a slice 3.5 (runtime.codex.hooks_enabled)
    // + 1 V0.3.1 slice 05 (workspace.operator_seat_name)
    // + 7 slice 27 (policies.claude_compaction.*)
    // + 3 OPR.0.3.4.9 (snapshots.periodic.*)
    // + 1 OPR.0.4.0.1 (ui.terminal.max_live_terminals)
    // + 2 OPR.0.4.6.MH1 (host.selected / host.name)
    // + 1 OPR.0.4.6.WF5 (workflow.exception_routing)
    // + 1 OPR.0.4.6.02 (terminal.status_bar)
    // + 5 OPR.0.4.6.FS-1 W2 (retention.enabled / transitions_days / watchdog_days /
    //   watchdog_keep_per_job / batch_size — the CLI-settable queue-retention knobs;
    //   + retention.usage_samples_days, 51-08 A2; + retention.events_days)
    // + 2 OPR.0.5.1 W2c (policies.idle_gate_qitem.scan_interval_seconds /
    //   active_wake_interval_seconds)
    // + 2 B6 founder ruling (policies.idle_gate_qitem.auto_register /
    //   opt_in_sessions — the not-default-on gate)
    // + 1 OPR.0.5.3.6 D1 (topology.root — the topology tree root)
    // + 1 OPR.0.5.9.5 Wave B (context.root)
    // + 1 S15 (onboarding.default_pack.enabled)
    // + 1 S04 (queue.pickup_stall_threshold_minutes)
    // + 2 S02 (queue.stuck_sweep_interval_seconds /
    //   stuck_sweep_unclaimed_age_minutes)
    // + 4 S01 (queue.wake_retry_interval_seconds / wake_retry_cap /
    //   wake_unconfirmed_window_minutes / wake_swap_grace_seconds)
    // + 1 OPR.0.5.9.4 (skills.root)
    // + 1 OPR.0.5.9.5 (context.system_world)
    // + 2 OPR.0.5.10.7 context-pressure policy thresholds → 68 total.
    // + 1 S07 local-time preference.
    // + 1 ui.enabled (web UI and its terminal WebSocket; default off; default on since the Studio ships on).
    // + 1 launch.non_interruptive (new-rig launch default; default off).
    // + 1 queue.wake_human_rung (#811; default "always").
    // + 1 output.compact (slice 15 compact command-output switch; default off).
    // + 1 provider.usage_windows (slice 01 Codex usage windows; default off).
    // + 1 output.whoami_peers (slice 15 P5 whoami peer bound; default 8).
    // + 1 usage.pi_cost_facts (slice 02 Pi cost from persisted entries; default off).
    // + 1 usage.pi_openrouter_charge (slice 02 K4 OpenRouter charge beside the Pi estimate; default off).
    // + 1 terminal.fixed_geometry (web pin opt-in; default off).
    expect(body.settings["terminal.fixed_geometry"]).toMatchObject({ value: false, source: "default" });
    // + 1 terminal.tmux_server (per-instance server selection; default inherit).
    expect(body.settings["terminal.tmux_server"]).toMatchObject({ value: "inherit", source: "default" });
    // + 1 terminal.macos_app (macOS --window launcher app; default unset / automatic).
    expect(body.settings["terminal.macos_app"]).toMatchObject({ value: "", source: "default", defaultValue: "" });
    // + 1 transport.verify_input_box (input-box evidence for verified Claude Code and Codex sends; default off).
    expect(body.settings["policies.claude_compaction.preparation_root"]).toMatchObject({ value: "", source: "default" });
    // + 1 bundle.services_enabled (service archive packing, preview and target installs; default off).
    expect(body.settings["transport.local_user_guard"]).toMatchObject({ value: false, source: "default", defaultValue: false });
    // + 4 transport.retry_* (CLI daemon-client retries; twin of the CLI keys).
    expect(body.settings["transport.retry_enabled"]).toMatchObject({ value: true, source: "default", defaultValue: true });
    expect(body.settings["transport.retry_attempts"]).toMatchObject({ value: 6, source: "default", defaultValue: 6 });
    expect(body.settings["bundle.services_enabled"]).toMatchObject({ value: false, source: "default", defaultValue: false });
    // (provider.subscription_moves was removed with the subscription move record, which nothing acted on.)
    // + 1 terminal.history_limit (rows of tmux scrollback in the block rig setup writes; default 10000).
    // + 1 skills.router_line.enabled (the seat-skills bootstrap line; default off).
    // + 1 instance-wide Claude compaction preparation root (#1445).
    // + 3 decisions.enabled / consumers / template_dir (slice 22 typed decisions; default off, none, shipped).
    // + 1 daemon.db_conflict (warn by default; optional pre-open conflict stop).
    // + 1 provider.selected (the providers chosen at rig setup --providers; default empty).
    // + 2 retention.stream_days / stream_max_items (slice 22 outcome 9 stream retention; default 30, 20000).
    // + 1 specs.builtins_visible (show built-in library entries by default).
    // + 1 stream.intake (issue #1856 queue intake routing; default queue.worker).
    // + 1 launch.codex_login_shell (defer to Codex's own login-shell setting; default off).
    // + 1 transport.draft_delivery (whether ordinary sends reach a seat whose prompt holds a draft; default deliver).
    // + 1 acp.to (the ACP agent's receiver; default empty).
    // + 1 daemon.seat_poll_interval_ms (#2687 the seat pollers' cadence; applied live, default 1000).
    // + 1 retention.events_days (the history-only event types of events; default 0 = keep).
    // + 1 retention.recaps_keep (count retention of superseded seat recaps; default 0 = keep all).
    // + 2 retention.closed_content_days, retention.closed_metadata_days (closed-work erasure; default 0 = keep).
    // + 1 retention.erasure_ledger (queue erasure's replay ledger; default empty = none).
    // + 1 ui.topology_remote_seats (read a remote rig's seats in the TUI topology; default off).
    // + 1 output.rebuild_recaps (optional rebuild briefing preview; default 3).
    // + 1 daemon.identity_poll_interval_ms (#3146 the identity reconciler's cadence; applied live, default 5000).
    // + 1 daemon.start_readiness_wait_seconds (#3637 how long a start waits for its child's readiness; default 180).
    // + 1 launch.claude_sideload (#3245 Claude seats load OpenRig's plugin folders; default on).
    // + 1 studio.environment_file (the managed Studio's environment file: its door and settings; default unset).
    // + 2 daemon.allowed_hosts, daemon.allowed_origins (the browser boundary's saved allowlists; default empty).
    // + 1 queue.stuck_sweep_max_rows_per_pass (#3635 max candidates per stuck-sweep pass; default 200, 0 = unlimited).
    // + 1 daemon.queue_wait_max_seconds (#4456 queue reads; default 50).
    // + 1 skills.core_leave_out (openrig-core skills this machine leaves out of its plugin copy; default none).
    // + 1 retention.recaps_keep (#4690).
    // + 1 policies.claude_compaction.live_conversation_max_delay_minutes (#4839 opt-in live-conversation delay; default 0, off).
    // + 1 retention.exec_run_events_days (#4903 exec run events kept after the run ends; default 30, 0 = keep).
    // + 1 files.studio_socket (the local Studio Files service's socket; default empty, none).
    // + 1 press.enabled (the Press's scheduled reminders; default true).
    // + 1 retention.send_log_text_days (a completed send-log message's text; default 90, 0 = keep).
    // + 1 runtime.codex.prereview_window_seconds (opt-in pre-review window for Codex PermissionRequest hooks; default 0, off).
    // + 1 policies.claude_compaction.post_restore_audit_mode (separate by default).
    // + 1 policies.seat_scale.on_demand_quiet_seconds and 1 launch.claude_sideload.
    // + 2 daemon.slow_operations_max_bytes / daemon.slow_operations_backups (the slow-operation log's size; 1048576 and 3).
    expect(Object.keys(body.settings).length).toBe(137);
    expect(body.settings["daemon.slow_operations_max_bytes"]).toMatchObject({ value: 1048576, source: "default", defaultValue: 1048576 });
    expect(body.settings["daemon.slow_operations_backups"]).toMatchObject({ value: 3, source: "default", defaultValue: 3 });
    expect(body.settings["policies.claude_compaction.post_restore_audit_mode"]).toMatchObject({ value: "separate", source: "default", defaultValue: "separate" });
    expect(body.settings["retention.recaps_keep"]).toMatchObject({ value: 0, source: "default", defaultValue: 0 });
    expect(body.settings["queue.stuck_sweep_max_rows_per_pass"]).toMatchObject({ value: 200, source: "default", defaultValue: 200 });
    expect(body.settings["daemon.queue_wait_max_seconds"]).toMatchObject({ value: 50, source: "default", defaultValue: 50 });
    expect(body.settings["daemon.identity_poll_interval_ms"]).toMatchObject({ value: 5000, source: "default", defaultValue: 5000 });
    expect(body.settings["launch.claude_sideload"]).toMatchObject({ value: true, source: "default", defaultValue: true });
    expect(body.settings["output.rebuild_recaps"]).toMatchObject({ value: 3, source: "default", defaultValue: 3 });
    expect(body.settings["launch.codex_login_shell"]).toMatchObject({ value: false, source: "default", defaultValue: false });
    expect(body.settings["ui.topology_remote_seats"]).toMatchObject({ value: false, source: "default", defaultValue: false });
    expect(body.settings["transport.draft_delivery"]).toMatchObject({ value: "deliver", source: "default", defaultValue: "deliver" });
    expect(body.settings["retention.events_days"]).toMatchObject({ value: 0, source: "default", defaultValue: 0 });
    expect(body.settings["retention.closed_content_days"]).toMatchObject({ value: 0, source: "default", defaultValue: 0 });
    expect(body.settings["retention.closed_metadata_days"]).toMatchObject({ value: 0, source: "default", defaultValue: 0 });
    expect(body.settings["retention.send_log_text_days"]).toMatchObject({ value: 90, source: "default", defaultValue: 90 });
    expect(body.settings["retention.erasure_ledger"]).toMatchObject({ value: "", source: "default", defaultValue: "" });
    expect(body.settings["specs.builtins_visible"]).toMatchObject({ value: true, source: "default", defaultValue: true });
    expect(body.settings["stream.intake"]).toMatchObject({ value: "queue.worker", source: "default", defaultValue: "queue.worker" });
    expect(body.settings["retention.stream_days"]).toMatchObject({ value: 30, source: "default", defaultValue: 30 });
    expect(body.settings["retention.stream_max_items"]).toMatchObject({ value: 20000, source: "default", defaultValue: 20000 });
    expect(body.settings["retention.exec_run_events_days"]).toMatchObject({ value: 30, source: "default", defaultValue: 30 });
    expect(body.settings["decisions.enabled"]).toMatchObject({ value: false, source: "default", defaultValue: false });
    expect(body.settings["provider.selected"]).toMatchObject({ value: "", source: "default", defaultValue: "" });
    expect(body.settings["terminal.history_limit"]).toMatchObject({ value: 10000, source: "default", defaultValue: 10000 });
    expect(body.settings).not.toHaveProperty("provider.subscription_moves");
    expect(body.settings["launch.non_interruptive"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["runtime.readiness_timeout_seconds"]).toMatchObject({ value: 30, source: "default" });
    expect(body.settings["ui.enabled"]).toMatchObject({ value: true, source: "default" });
    expect(body.settings["ui.timezone"]).toMatchObject({ value: "America/Los_Angeles", source: "default" });
    expect(body.settings["daemon.port"]?.source).toBe("default");
    expect(body.settings["health.context_pressure.warning_percent"]).toMatchObject({
      value: 95,
      source: "default",
      defaultValue: 95,
    });
    expect(body.settings["health.context_pressure.critical_percent"]).toMatchObject({
      value: 99,
      source: "default",
      defaultValue: 99,
    });
    expect(body.settings["ui.preview.refresh_interval_seconds"]?.value).toBe(3);
    expect(body.settings["ui.preview.max_pins"]?.value).toBe(4);
    expect(body.settings["ui.preview.default_lines"]?.value).toBe(50);
    expect(body.settings["recovery.auto_drive_provider_prompts"]?.value).toBe(false);
    expect(body.settings["recovery.provider_auth_env_allowlist"]?.value).toBe("");
    expect(body.settings["host.selected"]).toMatchObject({ value: "local", source: "default" });
    expect(body.settings["host.name"]).toMatchObject({ value: "localhost", source: "default" });
    expect(body.settings["onboarding.default_pack.enabled"]).toMatchObject({ value: true, source: "default" });
    expect(String(body.settings["workspace.projects_root"]?.value)).toMatch(/projects$/);
    expect(String(body.settings["workspace.catalog_path"]?.value)).toMatch(/workspace\.yaml$/);
    expect(String(body.settings["context.root"]?.value)).toMatch(/context$/);
    expect(body.settings["context.system_world"]).toMatchObject({ value: "default", source: "default" });
    expect(body.settings["workspace.field_notes_root"]).toBeUndefined();
    expect(body.settings["workspace.dogfood_evidence_root"]).toBeUndefined();
  });

  it("GET /api/config/:key returns the resolved value", async () => {
    store.set("workspace.root", "/custom/ws");
    const app = buildApp();
    const res = await app.request("/api/config/workspace.root");
    expect(res.status).toBe(200);
    const body = await res.json() as { value: string; source: string };
    expect(body.value).toBe("/custom/ws");
    expect(body.source).toBe("file");
  });

  it("GET /api/config/retention.events_days shows the default 0, POST 3 keeps 3 and POST 0 keeps 0", async () => {
    const app = buildApp();
    const before = await app.request("/api/config/retention.events_days");
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({ value: 0, source: "default" });
    const res = await app.request("/api/config/retention.events_days", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "3" }),
    });
    expect(res.status).toBe(200);
    const after = await app.request("/api/config/retention.events_days");
    expect(await after.json()).toMatchObject({ value: 3, source: "file" });
    expect(JSON.parse(readFileSync(configPath, "utf-8")).retention.eventsDays).toBe(3);
    const zero = await app.request("/api/config/retention.events_days", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "0" }),
    });
    expect(zero.status).toBe(200);
    expect(await (await app.request("/api/config/retention.events_days")).json()).toMatchObject({ value: 0, source: "file" });
  });

  it("GET /api/config rebases persisted legacy workspace defaults", async () => {
    store.set("workspace.root", "/custom/ws");
    store.set("workspace.slices_root", "/custom/ws/slices");
    store.set("workspace.steering_path", "/custom/ws/steering/STEERING.md");
    const app = buildApp();
    const res = await app.request("/api/config");
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: Record<string, { value: unknown; source: string }> };
    expect(body.settings["workspace.slices_root"]).toMatchObject({
      value: "/custom/ws/missions",
      source: "default",
    });
    expect(body.settings["workspace.steering_path"]).toMatchObject({
      value: "/custom/ws/STEERING.md",
      source: "default",
    });
  });

  it("GET /api/config/:key 400s on unknown key", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.bogus");
    expect(res.status).toBe(400);
    const body = await res.json() as { validKeys: string[] };
    expect(body.validKeys).toContain("workspace.root");
  });

  it.each(["GET", "POST", "DELETE"] as const)(
    "%s /api/config/context.packs_root refuses the removed key with its replacement",
    async (method) => {
      const app = buildApp();
      const res = await app.request("/api/config/context.packs_root", {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({ value: "/legacy" }) : undefined,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ replacement: "context.root" });
    },
  );

  it("GET /api/config refuses a persisted context.packsRoot before projecting settings", async () => {
    writeFileSync(configPath, JSON.stringify({ context: { packsRoot: "/legacy" } }));
    const res = await buildApp().request("/api/config");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("context.root") });
  });

  it("GET /api/config/context.root preserves removed environment-setting guidance", async () => {
    process.env.OPENRIG_CONTEXT_PACKS_ROOT = "/legacy";

    const res = await buildApp().request("/api/config/context.root");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("OPENRIG_CONTEXT_ROOT"),
    });
  });

  it("GET /api/config/context.root preserves removed persisted-setting guidance", async () => {
    writeFileSync(configPath, JSON.stringify({ context: { packsRoot: "/legacy" } }));

    const res = await buildApp().request("/api/config/context.root");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("context.root") });
  });

  it("POST /api/config/:key sets the value and persists to disk", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.slices_root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "/custom/slices" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; resolved: { value: string } };
    expect(body.ok).toBe(true);
    expect(body.resolved.value).toBe("/custom/slices");
    // Disk persisted
    expect(JSON.parse(readFileSync(configPath, "utf-8")).workspace.slicesRoot).toBe("/custom/slices");
  });

  it.each([["3", 3], [" 007 ", 7]] as const)(
    "round-trips a live terminal limit of %j through the API and CLI",
    async (value, limit) => {
      const app = buildApp();
      const key = "ui.terminal.max_live_terminals";
      const res = await app.request(`/api/config/${key}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
      });
      expect(res.status).toBe(200);
      const saved = { value: limit, source: "file" };
      expect(new ConfigStore(configPath).resolveWithSource(key)).toMatchObject(saved);
      const read = await app.request(`/api/config/${key}`);
      expect(await read.json()).toMatchObject(saved);
      expect(JSON.parse(readFileSync(configPath, "utf-8")).ui.terminal.maxLiveTerminals).toBe(limit);
    },
  );

  it("POST /api/config/:key 400s without value field", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  // Slice 27 BLOCKING-FIX — /api/config POST must reject invalid
  // threshold_percent input. The route catches the error thrown by
  // SettingsStore.set and maps it to 400; the integration test asserts
  // the contract end-to-end so a future drift gets caught at CI.
  describe("POST /api/config/policies.claude_compaction.threshold_percent strict validation", () => {
    const rejectCases = ["0", "101", "-1", "80abc", "80.5", "", " ", "NaN", "Infinity"];

    for (const raw of rejectCases) {
      it(`returns 400 for ${JSON.stringify(raw)}`, async () => {
        const app = buildApp();
        const res = await app.request("/api/config/policies.claude_compaction.threshold_percent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: raw }),
        });
        expect(res.status).toBe(400);
        const body = await res.json() as { error?: string };
        expect(body.error).toMatch(/integer|number|in \[1, 100\]/);
      });
    }

    it("accepts valid integer in range and persists to disk", async () => {
      const app = buildApp();
      const res = await app.request("/api/config/policies.claude_compaction.threshold_percent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "60" }),
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, "utf-8")).policies.claudeCompaction.thresholdPercent).toBe(60);
    });
  });

  it("DELETE /api/config/:key resets to default", async () => {
    store.set("workspace.slices_root", "/x");
    const app = buildApp();
    const res = await app.request("/api/config/workspace.slices_root", { method: "DELETE" });
    expect(res.status).toBe(200);
    const body = await res.json() as { resolved: { source: string } };
    expect(body.resolved.source).toBe("default");
  });

  it("POST /api/config/init-workspace creates the canonical six-item workspace", async () => {
    const root = join(tmpDir, "workspace");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { root: string; subdirs: Array<{ name: string }>; files: Array<{ relPath: string }> };
    expect(body.root).toBe(root);
    expect(body.subdirs.map((s) => s.name)).toEqual(["missions", "exhaust"]);
    expect(body.files.map((file) => file.relPath)).toEqual(["SPEC.md", "project.yaml", "workspace.yaml", ".gitignore"]);
    for (const path of ["SPEC.md", "project.yaml", "workspace.yaml", ".gitignore", "missions", "exhaust"]) {
      expect(existsSync(join(root, path))).toBe(true);
    }
    for (const retired of ["README.md", "STEERING.md", "artifacts", "evidence", "progress", "field-notes", "specs", "dogfood-evidence", "skills", "context", "state"]) {
      expect(existsSync(join(root, retired))).toBe(false);
    }
  });

  it("POST /api/config/init-workspace --dry-run does not write", async () => {
    const root = join(tmpDir, "ws-dry");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, dryRun: true }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(root)).toBe(false);
  });

  it("POST /api/config/init-workspace preserves existing files even with force", async () => {
    const root = join(tmpDir, "ws-existing");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "SPEC.md"), "operator-owned", "utf-8");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, force: true }),
    });
    expect(res.status).toBe(200);
    expect(readFileSync(join(root, "SPEC.md"), "utf-8")).toBe("operator-owned");
  });

  it("503 when settingsStore is missing from context", async () => {
    const app = new Hono();
    app.route("/api/config", configRoutes());
    const res = await app.request("/api/config");
    expect(res.status).toBe(503);
  });

  it("project-only initialization does not consult mission-note overrides", async () => {
    const root = join(tmpDir, "project-only-workspace");
    expect(existsSync(root)).toBe(false);
    const original = process.env.OPENRIG_MISSION_NOTES_TEMPLATE_PATH;
    process.env.OPENRIG_MISSION_NOTES_TEMPLATE_PATH = join(tmpDir, "does-not-exist.md");
    try {
      const app = buildApp();
      const res = await app.request("/api/config/init-workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root }),
      });
      expect(res.status).toBe(200);
      expect(existsSync(root)).toBe(true);
      expect(existsSync(join(root, "missions", "getting-started"))).toBe(false);
    } finally {
      if (original === undefined) delete process.env.OPENRIG_MISSION_NOTES_TEMPLATE_PATH;
      else process.env.OPENRIG_MISSION_NOTES_TEMPLATE_PATH = original;
    }
  });
});
