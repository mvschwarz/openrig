import { Command } from "commander";
import { ConfigStore, ENV_MAP, VALID_KEYS, ignoredOriginEntries, type ResolvedSetting, type ValidKey } from "../config-store.js";
import { initWorkspaceCommand } from "./config-init-workspace.js";
import { readOpenRigEnv, readOpenRigUrl } from "../openrig-compat.js";
import { DAEMON_RESTART_HINT } from "../daemon-restart-hint.js";
import { markNeedsNoDaemon } from "../selected-home.js";

/** The settings `rig daemon startup on` writes into the unit or agent (daemon-startup.ts): a daemon the OS manager starts
 *  takes them from there, not from config.json. */
const STARTUP_RECORDED_KEYS = new Set(["daemon.port", "daemon.host", "db.path", "transcripts.enabled", "transcripts.path"]);

function formatRow(key: string, value: unknown): string {
  const hint = key === "daemon.host" ? " — daemon.host is a configuration value, not a listener list. See rig daemon status." : "";
  return `${key.padEnd(28)} ${value}${hint}`;
}

function summarizeSettings(store: ConfigStore): Record<ValidKey, ResolvedSetting> {
  return store.resolveAllWithSource();
}

interface ContextPressureFallbackInfo {
  effectiveValue: number;
  explanation: string;
}

/**
 * Returns fallback explanation and effective default value if setting/resetting a context-pressure
 * key caused an inverted threshold pair to be rejected and fall back to 95/99 defaults in this shell.
 * Returns null if no pair rejection occurred.
 */
function getContextPressureFallbackInfo(store: ConfigStore, key: string): ContextPressureFallbackInfo | null {
  if (key !== "health.context_pressure.warning_percent" && key !== "health.context_pressure.critical_percent") {
    return null;
  }
  const state = store.resolveContextPressurePolicyState();
  if (!state.rejectedPair) {
    return null;
  }

  const warnKey = "health.context_pressure.warning_percent" as const;
  const critKey = "health.context_pressure.critical_percent" as const;
  const envSources: string[] = [];
  if (state.warning.source === "env") {
    envSources.push(`${ENV_MAP[warnKey].primary}=${state.warning.value}`);
  }
  if (state.critical.source === "env") {
    envSources.push(`${ENV_MAP[critKey].primary}=${state.critical.value}`);
  }
  const envDetails = envSources.length > 0 ? ` from ${envSources.join(", ")}` : "";
  const explanation = `; inverted pair ${state.rejectedPair.warning}/${state.rejectedPair.critical}${envDetails} falls back to 95/99 defaults in this shell`;
  const effectiveValue = key === warnKey ? 95 : 99;
  return { effectiveValue, explanation };
}

// These settings remain boot-only; capture interval/line settings and the two poll intervals reload live.
const BOOT_ONLY_KEYS = ["daemon.port", "daemon.host", "daemon.db_conflict", "db.path", "terminal.tmux_server",
  "daemon.slow_operations_max_bytes", "daemon.slow_operations_backups"];
// The running daemon checks config.json about once a second and moves its pollers to a changed value.
const LIVE_POLL_KEYS = ["daemon.seat_poll_interval_ms", "daemon.identity_poll_interval_ms"];
const BOOT_ONLY_PREFIXES = ["transcripts.enabled", "transcripts.path"];

/** The slow-operation log's two settings take their default, not the saved value, while this shell's environment gives
 *  one that isn't valid (config-store.ts): names that variable and value, or null when it doesn't apply. */
function rejectedSlowOpEnv(key: string, resolved: ResolvedSetting): string | null {
  if (resolved.source !== "default") return null;
  if (key !== "daemon.slow_operations_max_bytes" && key !== "daemon.slow_operations_backups") return null;
  const raw = readOpenRigEnv(ENV_MAP[key].primary, ENV_MAP[key].legacy);
  return raw !== undefined && raw !== "" ? `${ENV_MAP[key].primary}=${raw}` : null;
}

function isBootOnlyKey(key: string): boolean {
  return BOOT_ONLY_KEYS.includes(key) || BOOT_ONLY_PREFIXES.some((p) => key.startsWith(p));
}

export function configCommand(
  configPath?: string,
  deps?: {
    /** SWEEP-c test seam: is a daemon currently running? Production probes healthz. */
    probeDaemonRunning?: () => Promise<boolean>;
  },
): Command {
  const cmd = new Command("config").description("Inspect and change OpenRig configuration");
  const store = new ConfigStore(configPath);
  const probeDaemonRunning = deps?.probeDaemonRunning ?? (async () => {
    try {
      const { getDaemonStatus } = await import("../daemon-lifecycle.js");
      const { realDeps } = await import("./daemon.js");
      const status = await getDaemonStatus(realDeps());
      return status.state === "running";
    } catch {
      return false; // probe failure = no notice (never a false claim)
    }
  });

  cmd
    .option("--json", "JSON output for agents (resolved RiggedConfig)")
    .option("--with-source", "Include source/default per key (honest provenance)")
    .addHelpText("after", `
Examples:
  rig config                                 # show all resolved config
  rig config --json                          # JSON RiggedConfig (structured)
  rig config --json --with-source            # JSON per-key with source + default
  rig config get daemon.port                 # read a single key
  rig config get workspace.slices_root --show-source
  rig config set daemon.port 7434            # change a value
  rig config set workspace.slices_root /path # configure a workspace path
  rig config reset                           # delete config file, revert all to defaults
  rig config reset workspace.slices_root     # clear one key, revert to default
  rig config init-workspace                  # scaffold a repo-ready project workspace

Keys:
  daemon.*               port, host, seat_poll_interval_ms (startup-only seat-pollers cadence, 1000–2000; default 1000),
                         identity_poll_interval_ms (startup-only identity-reconciler cadence, 5000–30000; default 5000),
                         start_readiness_wait_seconds (how long a start waits for its child's readiness, in seconds; default 180)
                         queue_wait_max_seconds (ceiling for queue reads, in seconds; default 50)
                         allowed_hosts, allowed_origins (comma lists: extra names and browser origins the daemon accepts,
                         read at startup; OPENRIG_ALLOWED_HOSTS / OPENRIG_ALLOWED_ORIGINS win whenever set)
                         slow_operations_max_bytes, slow_operations_backups (logs/slow-operations.jsonl rotates past
                         max_bytes and keeps that many rotated files; defaults 1048576 and 3, whole numbers from 1
                         (backups at most 1000);
                         read at daemon start, so restart the daemon to apply; disk use is about (backups + 1) x max_bytes)
                         daemon.host is configuration, not a listener list. See rig daemon status.
  db.path
  transcripts.*          enabled, path, lines, poll_interval_seconds
                         (lines/poll_interval set scrollback CAPTURE depth + cadence.
                         Thin CLAUDE transcripts usually are NOT these — they mean the
                         seat's fullscreen renderer, whose alternate screen emits no
                         scrollback. OpenRig launches Claude with
                         CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 by default; set
                         OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 to opt back into fullscreen.)
  workspace.*            root, slices_root, steering_path, specs_root,
                         projects_root, catalog_path, operator_seat_name
  topology.root          the topology tree root (instance altitude at its top; default $OPENRIG_HOME/topology)
  context.root           addressable context library for 'rig context add' (default $OPENRIG_HOME/context)
  context.system_world   default System World, replacement manifest path, or disabled
  specs.builtins_visible show built-ins in spec inventory (default true)
  skills.root            versioned skill catalog (default $OPENRIG_HOME/skills)
  skills.router_line.enabled  the person's yes to the seat-skills line (one line plus OpenRig's markers) in AGENTS.md / CLAUDE.md (default false)
  skills.core_leave_out  openrig-core skills this machine leaves out of its plugin copy, e.g. digests when another copy is
                         installed (default none; applied at each daemon start; a skill taken off the list returns with the
                         next openrig-core version, or at once after removing $OPENRIG_HOME/plugins/openrig-core and restarting)
  onboarding.default_pack.enabled  deliver the two-part fresh-seat mental-model pack (default on)
  health.context_pressure.*        context-pressure warning/critical percentages (defaults 95/99)
  files.allowlist        name:/abs/path,name:/abs/path
  files.studio_socket    absolute path of this machine's Studio Files socket: the roots Studio serves are saved and
                         versioned through it (default empty: Core saves every root; restart the daemon)
  progress.scan_roots    name:/abs/path,name:/abs/path
  ui.timezone            IANA timezone for the TUI's times, the Feed's included (default America/Los_Angeles; reopen TUI after
                         changing), and for Studio's Press and Home days when set. Left unset, Studio uses the zone a browser
                         reported to it, else the machine's clock
  ui.enabled             serve the web UI: the Studio when this install ships it (default on; restart the daemon)
  press.enabled          Studio's daily Press reminders (default on; restart the daemon). Off stops the ones Studio
                         registered and keeps their history; anyone else's are left alone
  ui.topology_remote_seats  TUI topology: read a remote rig's seats through this daemon inside a reachable
                         http-transport host, instead of the rig ps pointer (default off; reopen the TUI after changing)
  ui.preview.*           refresh_interval_seconds, max_pins, default_lines
  ui.terminal.max_live_terminals
                         cap on simultaneously-live web-client terminals (effective default 2)
  studio.environment_file  a JSON file that puts a door (a server hooks module) in front of Studio; a file that fails
                         its checks keeps Studio off (with the reason); "" (default) serves the ordinary local Studio
  recovery.*             auto_drive_provider_prompts, provider_auth_env_allowlist
  agents.*               advisor_session, operator_session
  feed.subscriptions.*   action_required, approvals, shipped, progress, audit_log
  runtime.codex.*        hooks_enabled
  runtime.codex.prereview_window_seconds
                         how long a Codex seat's permission request waits in Needs you for a person's answer before Codex
                         carries on as usual (its own review or the terminal prompt). 0-120 seconds, larger values are
                         capped; default 0, off. Read at the seat's next launch
  runtime.readiness_timeout_seconds
                         harness readiness window for new seats and handover successors (1–600; default 30)
  workflow.*             exception_routing (orchestrator | human_only — the maturity-dial host default)
  policies.claude_compaction.*
                         enabled, threshold_percent, compact_instruction,
                         message_inline, message_file_path
  policies.idle_gate_qitem.scan_interval_seconds
  policies.idle_gate_qitem.active_wake_interval_seconds
  policies.seat_scale.*  enabled, observe, idle_threshold_minutes (60–525600, default 240),
                         max_reaps_per_24h (1–10000, default 12), protected_rigs, opt_in_rigs,
                         on_demand_quiet_seconds (30–86400, default 120: how long an on_demand seat
                         waits after its work before it sleeps)
                         (the idle-seat reaper's opt-in policy; off by default)
  snapshots.periodic.*   enabled, interval_seconds, retention_keep
  queue.*                pickup_stall_threshold_minutes (S04 pickup-receipt stall threshold),
                         stuck_sweep_interval_seconds, stuck_sweep_unclaimed_age_minutes,
                         stuck_sweep_max_rows_per_pass (S02 standing stuck sweep; default 200, 0 = unlimited),
                         wake_retry_interval_seconds, wake_retry_cap, wake_unconfirmed_window_minutes,
                         wake_swap_grace_seconds (S01 wake-or-escalate ladder),
                         wake_human_rung (always | explicit-only — post agent-to-agent escalations to a person;
                           explicit-only posts rows addressed to a person; other agent work stays visible,
                           permission prompts still reach a person,
                           choice prompts follow this setting; unavailable human delivery stays a visible row;
                           an unreadable registry does not suppress eligibility; delivery still needs a ready route)
  retention.*            enabled, transitions_days, watchdog_days, usage_samples_days,
                         watchdog_keep_per_job, batch_size
  retention.exec_run_events_days  delete a rig exec run's recorded events N days after the run's outcome
                         (default 30); 0 keeps them
  retention.recaps_keep  keep this many superseded recaps per seat after each successful recap-write.
                         0 keeps all (default). The current RECAP.md is separate. Removed recaps can't be recovered.
  retention.events_days  delete the history-only event types (views, snapshots, watchdog firings, queue events) older
                         than N days; 0 keeps them (default). Removed events no longer replay from /api/events, leave
                         the telemetry export, the log and the feed, and can't be brought back. Read at the next sweep
                         (daily and at daemon start)
  retention.closed_content_days  remove the content of closed queue work (done, canceled, denied, handed-off) N
                         days after it closed; the row stays, without content. 0 keeps it (default). Can't be undone
  retention.closed_metadata_days  delete closed queue rows N days after they closed, keeping only their ids so a retry
                         can't recreate them. 0 keeps them (default). Both read at the next sweep; "rig queue erase
                         --routine --apply" runs them now
  retention.send_log_text_days  remove a completed sent message's text N days after it was sent; who sent it, to whom,
                         when and the outcome stay. 90 by default; 0 keeps the text. Nothing is removed in the first
                         14 days after an install gets this setting. Held, pending and in-flight messages, queue
                         notifications and native-route requests keep their text. To keep messages first, on each
                         machine (each keeps its own send log): "rig queue outbox-list <seat> --limit -1 --json >
                         <file>.json", or once for each rig "rig queue outbox-list --rig <rig> --limit -1 --json >
                         <file>.json" for its sent and received; then check the file's count and that the bodies
                         aren't empty. An older rig refuses this key; upgrade steps are in
                         docs/reference/queue-erasure.md. Read at the next sweep
  retention.erasure_ledger  an absolute file where queue erasure appends each erased id and its action, one JSON
                         line each, before it commits them; keep it outside backups and replay it with "rig queue
                         erase --ids <file> --apply" after a restore. Empty keeps no ledger (default)
  launch.non_interruptive  accept harness first-launch warnings at full bypass for new rigs (default off)
  launch.codex_login_shell  defer to Codex's own login-shell setting in managed Codex seats (default off)
                         Off adds allow_login_shell=false: tool commands inherit the seat's environment, so plain rig
                         works wherever OpenRig is installed. Inherited setup isn't re-run per command: setup only in
                         login or rc files (including a tmux default-command that isn't a login shell) and shell
                         functions or aliases may be absent. On omits that override; it doesn't force login shells,
                         and a login file that sets PATH outright can then hide rig. Applies at each seat's next
                         launch; a restart in place keeps the running choice.
  launch.claude_sideload  Claude seats load OpenRig's plugin folders through CLAUDE_CODE_PLUGIN_DIRS (default on).
                         Turn it off for a Claude login whose managed settings set disableSideloadFlags: seats then
                         start without those folders, get their skills as a list of files to read, sent at startup,
                         and each launch names what it couldn't deliver. Applies at each seat's next launch.
  terminal.inherit_tmux_environment  inherit stored tmux global values for new agents and successors (default off)
                         POSIX launches otherwise start from daemon + seat environment, preserving shell startup.
                         Turn on for custom setups that intentionally rely on tmux globals. Running agents are unchanged.
                         If the scoped boundary is unavailable, launch continues with its previous environment and a diagnostic.
  terminal.fixed_geometry  use 90x27 web geometry while subscribed (default off; other viewers share the pinned size)
  terminal.status_bar    show the inner tmux status bar on launch (default off)
  terminal.tmux_server   inherit the launching server, or isolated per OpenRig home (restart required). Unset, a new home
                         whose first kernel boot finds another home's seats on that server isolates itself
  terminal.history_limit rows of tmux scrollback per pane in the ~/.tmux.conf block rig setup writes (2000-1000000; default 10000).
                         To keep more: rig config set terminal.history_limit 50000, then rig setup. A running tmux server keeps
                         its old limit until it restarts or you run tmux source-file ~/.tmux.conf; before tmux 3.7 that changes new panes only
  output.compact         short default output for queue writes, queue show, queue transitions and whoami peers (default off)
                         --full opts out: queue transitions returns the full log, queue show the complete record, and whoami the complete payload, not its usual identity projection. whoami --all-peers keeps that projection with every peer
  output.whoami_peers    with output.compact on, how many peers rig whoami --json lists, edge peers first; --all-peers lists all (default 8)
  output.rebuild_recaps  superseded recap paths previewed in rebuild briefings (default 3; 0 lists all)
  bundle.services_enabled Service-backed bundle packing, preview and target installs (default off)
  provider.usage_windows Codex and Claude usage windows in rig provider status (Codex read on request; Claude from its seats' status lines) (default off)
  provider.selected      the providers chosen at rig setup --providers (claude, codex or claude,codex); kernel boot uses only these (default empty: every signed-in provider)
  usage.pi_cost_facts    Pi seats report model-priced cost from their persisted session entries to rig usage cost (default off)
  usage.pi_openrouter_charge  with usage.pi_cost_facts on, Pi seats look up OpenRouter's actual charge for their requests, shown beside the estimate (default off; changes take effect when a Pi seat next launches or resumes; earlier outcomes stay visible)
  transport.verify_input_box  with --verify, a send to a Claude Code or Codex seat (also queue wakes) reads verified only when the seat was proven idle before the paste and its input box showed the exact text before Enter and was empty after it, on the same pane process; a busy or unknown seat, and anything else, reads unconfirmed, not failed. Reporting only (default off)
  transport.local_user_guard  on a Mac, the CLI refuses a local daemon whose reported user, checked with ps, isn't yours; an explicit OPENRIG_URL skips the check. A mitigation for reaching the wrong daemon, not authentication (default off)
  transport.retry_enabled    retry transient daemon reads and writes proven not delivered (default true)
  transport.retry_base_ms    initial full-jitter window (default 1000). Each call gets one budget, its own timeout (5 seconds unless the caller names one); retries and waits fit inside it
  transport.retry_cap_ms     maximum full-jitter window (default 30000)
  transport.retry_attempts   maximum attempts, including the first (default 6)
  transport.draft_delivery  deliver (default): a rig send or work notice to a seat whose prompt holds a person's draft goes through: the message is pasted at the current cursor into the draft (normally its end), then Enter is sent to submit the combined input, and the send's result says whether that was confirmed. OpenRig can't read every prompt layout: where it doesn't detect the draft, the result doesn't mention it, and refuse doesn't stop the send. refuse: such a send is refused, and a work notice retried once the prompt is clear, where OpenRig detects the draft. A draft found only by reading the input box may leave that retry waiting for the seat's next activity change or the stuck sweep, rather than the moment the draft clears. Either way, menus and permission prompts are refused, a per-seat typing guard still holds, managed compaction waits for an empty prompt, and a send with --wait-for-idle still waits
  decisions.enabled      typed decisions (OpenRouter + Jev) for the consumers in decisions.consumers, with OPENROUTER_API_KEY from the
                         rig process that runs them; off makes no provider calls (default off). rig project decisions status shows the state
  decisions.consumers    comma-separated consumers that may call (supported: stream; default none). An unknown name makes no calls
  decisions.template_dir absolute folder of <name>.yaml templates that replace the shipped ones (default empty: shipped templates only)
  acp.to                 the seat (member@rig) that receives tasks from rig acp serve when it isn't given --to, as when an ACP app
                         starts it from the ACP registry (default empty: none, so nothing is sent until one is set)

Precedence: CLI flag > environment variable > config file > default`)
    .action((opts: { json?: boolean; withSource?: boolean }) => {
      try {
        if (opts.withSource) {
          const all = summarizeSettings(store);
          if (opts.json) {
            console.log(JSON.stringify(all, null, 2));
          } else {
            for (const key of VALID_KEYS) {
              const r = all[key];
              console.log(formatRow(key, `${r.value}  (source: ${r.source})`));
            }
          }
          return;
        }
        // Default: structured RiggedConfig output (preserves pre-v0
        // bare-action shape so existing scripts / tests keep working).
        const config = store.resolve();
        if (opts.json) {
          console.log(JSON.stringify(config, null, 2));
        } else {
          const all = summarizeSettings(store);
          for (const key of VALID_KEYS) {
            const r = all[key];
            console.log(formatRow(key, `${r.value}  (source: ${r.source})`));
          }
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const getCmd = new Command("get")
    .argument("<key>", "Config key (e.g. daemon.port)")
    .option("--json", "JSON output with value + source + default")
    .option("--show-source", "Print value + source on a single line")
    .description("Read a single config value")
    .action((key: string, opts: { json?: boolean; showSource?: boolean }) => {
      try {
        if (opts.json || cmd.opts<{ json?: boolean }>().json) {
          console.log(JSON.stringify(store.resolveWithSource(key), null, 2));
          return;
        }
        // `--with-source` is the parent command's flag; commander accepts it on
        // either side of `get`, and it asks for the same line as `--show-source`.
        if (opts.showSource || cmd.opts<{ withSource?: boolean }>().withSource) {
          const r = store.resolveWithSource(key);
          console.log(`${r.value}\t(source: ${r.source})`);
          return;
        }
        console.log(String(store.get(key)));
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const setCmd = new Command("set")
    .argument("<key>", "Config key (e.g. daemon.port)")
    .argument("<value>", "Value to set")
    .description("Set a config value")
    .action(async (key: string, value: string) => {
      try {
        store.set(key, value);
        const resolved = store.resolveWithSource(key);
        const fallbackInfo = getContextPressureFallbackInfo(store, key);
        const rejectedEnv = rejectedSlowOpEnv(key, resolved);
        if (fallbackInfo) {
          console.log(`${key} file override saved; effective value ${fallbackInfo.effectiveValue} (source: default${fallbackInfo.explanation})`);
        } else if (rejectedEnv) {
          console.log(`${key} file override saved; effective value ${resolved.value} (source: default; ${rejectedEnv} isn't a valid value, and while it is set the default is used, not the saved value)`);
        } else {
          console.log(resolved.source === "env"
            ? `${key} = ${resolved.value} (source: env; file override saved but masked)`
            : resolved.source === "default"
              ? `${key} file override saved; effective value ${resolved.value} (source: default)`
              : `${key} = ${resolved.value}`);
        }
        if (key === "daemon.allowed_origins") for (const note of ignoredOriginEntries(value)) console.error(`warning: ${note}`);
        // OPENRIG_URL names the daemon this shell's commands reach, which reads its own machine's config.json: this command
        // saved only the file named here, so the notices below can't say that daemon applies it.
        const target = isBootOnlyKey(key) || LIVE_POLL_KEYS.includes(key) ? readOpenRigUrl() : undefined;
        // SWEEP-c: boot-only key + running daemon = stale-until-restart; say so loudly.
        if (isBootOnlyKey(key) && (await probeDaemonRunning())) {
          console.error(target
            ? `note: this saved '${key}' in ${store.configPath}; '${key}' is read at daemon boot, so the daemon at ${target} (OPENRIG_URL) uses it after its next restart only if that is the config.json it reads and its own environment doesn't set it; for a daemon on another machine, set it there and restart it there.`
            : resolved.source === "env"
              ? `note: '${key}' is read at daemon BOOT — the running daemon keeps its current value; the saved value remains masked after restart while the environment override is set.`
              : rejectedEnv
              ? `note: '${key}' is read at daemon BOOT — the running daemon keeps its current value; while ${rejectedEnv} is set, a restarted daemon uses the default ${resolved.value}, not the saved value, so unset ${ENV_MAP[key as ValidKey].primary} or give it a valid value before restarting (${DAEMON_RESTART_HINT}).`
              : `note: '${key}' is read at daemon BOOT — the running daemon keeps its current value; this takes effect on the next daemon restart (${DAEMON_RESTART_HINT}).`
                + (STARTUP_RECORDED_KEYS.has(key) ? ` If OpenRig starts at login (rig daemon startup on), run rig daemon startup on instead: its unit or agent records '${key}', and a restart through it keeps the recorded value.` : ""));
          if (key === "terminal.tmux_server") console.error("note: surviving sessions keep their previous server until deliberately stopped; rig terminal status shows the effective selection and any pending migration.");
        }
        if (LIVE_POLL_KEYS.includes(key) && (await probeDaemonRunning())) {
          console.error(target
            ? `note: this saved '${key}' in ${store.configPath}; the daemon at ${target} (OPENRIG_URL) applies it within about a second only if that is the config.json it reads and its own environment doesn't set it, so for a daemon on another machine, set it there. rig ps --resources shows the cadence it is using.`
            : resolved.source === "env"
              ? `note: the running daemon applies '${key}' within about a second unless its own environment sets it, as this shell's does; rig ps --resources shows the cadence it is using.`
              : `note: the running daemon applies '${key}' within about a second unless its own environment sets it; rig ps --resources shows the cadence it is using.`);
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const resetCmd = new Command("reset")
    .argument("[key]", "Optional config key to reset (omit to reset entire file)")
    .description("Clear a config override (or delete the entire file when no key given)")
    .action((key: string | undefined) => {
      try {
        store.reset(key);
        if (key) {
          const resolved = store.resolveWithSource(key);
          const fallbackInfo = getContextPressureFallbackInfo(store, key);
          if (fallbackInfo) {
            console.log(`${key} file override cleared; effective value ${fallbackInfo.effectiveValue} (source: default${fallbackInfo.explanation}).`);
          } else {
            console.log(resolved.source === "env"
              ? `${key} file override cleared; effective value ${resolved.value} (source: env; default: ${resolved.defaultValue}).`
              : `${key} reset to default (${resolved.value}).`);
          }
        } else {
          let envKeys: string[] = [];
          try {
            envKeys = Object.entries(store.resolveAllWithSource())
              .filter(([, resolved]) => resolved.source === "env")
              .map(([name]) => name);
          } catch (err) {
            console.error(`note: could not read effective configuration after reset: ${(err as Error).message}`);
          }
          console.log(envKeys.length
            ? `Config reset to defaults, except where the environment overrides them: ${envKeys.join(", ")}.`
            : "Config reset to defaults.");
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // `config get` only reads the store, so it runs for a selected home that names no daemon; `config set` probes one.
  cmd.addCommand(markNeedsNoDaemon(getCmd));
  cmd.addCommand(setCmd);
  cmd.addCommand(resetCmd);
  cmd.addCommand(initWorkspaceCommand(configPath));

  return cmd;
}
