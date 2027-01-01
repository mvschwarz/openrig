// Slice-17 mini-req 7 — BARE-RIG FRONT DOOR (founder, arch-reinforced).
//
// bare `rig` (no args) opens the TUI, k9s-style, TTY-AWARE:
//   - the guard checks BOTH stdin AND stdout isTTY — a pipe/redirect on
//     EITHER stream means a script is involved, so the front door does NOT
//     own the invocation and the normal commander usage path runs (prints
//     usage, exits fast, never hangs — `echo x | rig` must not block);
//   - first-impression degrade: transport, cwd/read, command/PATH, and
//     enforcement remain distinct typed axes; TUI-init failures stay concise;
//   - `--help`, `--version`, and every subcommand are ARGS, so they are
//     naturally excluded from bare invocation and behave unchanged.
import { BUILD_INFO } from "./build-info.js";
import path from "node:path";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import {
  DaemonClient,
  DaemonConnectionError,
  DaemonResponseError,
  DaemonTimeoutError,
} from "./client.js";

interface FrontDoorPermissionDiagnostic {
  transport: { state: "healthy" | "connect" | "timeout" | "response"; detail?: string };
  cwdRead: { state: "visible" | "denied" | "unknown" };
  commandPath: { state: "available" | "missing" | "unknown" };
  enforcement: {
    axis: "permission" | "sandbox" | "resource_trust" | "not_applicable";
    state: "aligned" | "drift" | "unknown";
    expected: string | null;
    effective: string | { defaultMode: string } | null;
    sourcePath: string | null;
    reason?: string;
  };
  configuration?: { comparison: "aligned" | "drift" | "unknown"; reason?: string };
  observedAt: string;
}

export type FrontDoorProbeResult =
  | { state: "ready" }
  | { state: "diagnostic"; diagnostic: FrontDoorPermissionDiagnostic };

type LegacyTransportProbeResult = { state: "connect" | "timeout" | "response"; message: string };

interface FrontDoorProbeClient {
  get(path: string, options?: { timeoutMs?: number }): Promise<{ status: number; data: unknown }>;
}

function transportDiagnostic(state: "connect" | "timeout" | "response", detail?: string): FrontDoorPermissionDiagnostic {
  return {
    transport: { state, ...(detail ? { detail } : {}) },
    cwdRead: { state: "unknown" },
    commandPath: { state: "unknown" },
    enforcement: {
      axis: "not_applicable",
      state: "unknown",
      expected: null,
      effective: null,
      sourcePath: null,
      reason: "transport_unavailable",
    },
    observedAt: new Date().toISOString(),
  };
}

/** Monorepo-first, bundled-fallback TUI entry resolution — the exact
 * resolveDaemonPath pattern (see daemon-lifecycle.ts): a dev checkout's
 * `packages/tui/dist` is the source of truth; an npm-install layout ships
 * the bundled copy next to the cli. Null = not found (caller degrades). */
export function resolveTuiPath(baseDir: string, exists: (p: string) => boolean = existsSync): string | null {
  const cliBaseDir = path.basename(baseDir) === "commands" ? path.resolve(baseDir, "..") : baseDir;
  const monorepo = path.join(path.resolve(cliBaseDir, "../../tui"), "dist/main.js");
  if (exists(monorepo)) return monorepo;
  const bundled = path.join(path.resolve(cliBaseDir, "../tui"), "dist/main.js");
  if (exists(bundled)) return bundled;
  return null;
}

export const USAGE_LINES = [
  "rig — the OpenRig control plane",
  "",
  "  rig              open the status dashboard (interactive terminal only; not agent chat)",
  "  rig tui          open the same status dashboard",
  "  rig terminal open saved:kernel --window   open the OpenRig TUI and operator in a new terminal tab/window",
  "                   After install, and whenever the person wants their agents: the agent runs it on the daemon desktop and checks the result",
  "  rig tui --shared dashboard-only fallback if that window cannot open",
  "  rig --help       full command list",
  "  rig up <rig>     bring a rig up",
  "  rig ps           list live seats",
];

export interface FrontDoorIo {
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  out?: (line: string) => void;
  err?: (line: string) => void;
  exit?: (code: number) => void;
  /** Typed daemon/current-seat probe (legacy booleans remain accepted for injected callers). */
  probeDaemon?: () => Promise<boolean | FrontDoorProbeResult | LegacyTransportProbeResult>;
  /** launch the TUI and resolve with its exit code */
  launchTui?: () => Promise<number>;
}

function envValue(env: NodeJS.ProcessEnv, current: string, legacy: string): string | undefined {
  return env[current]?.trim() || env[legacy]?.trim() || undefined;
}

/**
 * Managed seats request the strict current-seat diagnostic. Unmanaged shells
 * keep the cheap health-only path. Transport classes remain distinct.
 */
export async function probeFrontDoor(input: {
  client?: FrontDoorProbeClient;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<FrontDoorProbeResult> {
  const client = input.client ?? new DaemonClient(undefined, { timeoutMs: 1500 });
  const env = input.env ?? process.env;
  const nodeId = envValue(env, "OPENRIG_NODE_ID", "RIGGED_NODE_ID");
  const sessionName = envValue(env, "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  const identityQuery = nodeId
    ? `nodeId=${encodeURIComponent(nodeId)}`
    : sessionName
      ? `sessionName=${encodeURIComponent(sessionName)}`
      : null;
  const path = identityQuery
    ? `/api/whoami?${identityQuery}&compact=1&diagnostics=permission`
    : "/healthz";
  try {
    const res = await client.get(path, { timeoutMs: 1500 });
    if (res.status < 200 || res.status >= 300) {
      return { state: "diagnostic", diagnostic: transportDiagnostic("response", `daemon returned HTTP ${res.status}`) };
    }
    if (!identityQuery) return { state: "ready" };
    const identity = (res.data as { identity?: { runtime?: string; agentRef?: string } } | null)?.identity;
    // Infrastructure terminals have no harness permission configuration to
    // diagnose. This permits the TUI; it does not relabel unknown diagnostics.
    if (identity?.runtime === "terminal" && identity.agentRef === "builtin:terminal") return { state: "ready" };
    const diagnostic = (res.data as { permissionDrift?: FrontDoorPermissionDiagnostic } | null)?.permissionDrift;
    if (!diagnostic) {
      return { state: "diagnostic", diagnostic: transportDiagnostic("response", "daemon response omitted permission diagnostics") };
    }
    if (
      diagnostic.transport.state === "healthy"
      && diagnostic.cwdRead.state === "visible"
      && diagnostic.commandPath.state === "available"
      && diagnostic.enforcement.state === "aligned"
    ) {
      return { state: "ready" };
    }
    return { state: "diagnostic", diagnostic };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof DaemonTimeoutError) return { state: "diagnostic", diagnostic: transportDiagnostic("timeout", detail) };
    if (error instanceof DaemonResponseError) return { state: "diagnostic", diagnostic: transportDiagnostic("response", detail) };
    if (error instanceof DaemonConnectionError) return { state: "diagnostic", diagnostic: transportDiagnostic("connect", detail) };
    return { state: "diagnostic", diagnostic: transportDiagnostic("response", detail) };
  }
}

function normalizeProbe(result: boolean | FrontDoorProbeResult | LegacyTransportProbeResult): FrontDoorProbeResult {
  if (result === true) return { state: "ready" };
  if (result === false) return { state: "diagnostic", diagnostic: transportDiagnostic("connect", "cannot connect to the OpenRig daemon") };
  switch (result.state) {
    case "ready":
    case "diagnostic":
      return result;
    case "connect":
    case "timeout":
    case "response":
      return { state: "diagnostic", diagnostic: transportDiagnostic(result.state, result.message) };
  }
}

function renderDiagnostic(diagnostic: FrontDoorPermissionDiagnostic): string {
  const label = diagnostic.enforcement.axis === "resource_trust"
    ? "resource trust"
    : diagnostic.enforcement.axis;
  const effective = typeof diagnostic.enforcement.effective === "object" && diagnostic.enforcement.effective !== null
    ? diagnostic.enforcement.effective.defaultMode
    : diagnostic.enforcement.effective;
  const parts = [
    `transport: ${diagnostic.transport.state}`,
    `cwd/read: ${diagnostic.cwdRead.state}`,
    `command/PATH: ${diagnostic.commandPath.state}`,
    `${label}: ${diagnostic.enforcement.state.toUpperCase()}`,
  ];
  if (diagnostic.transport.detail) parts.push(`detail=${diagnostic.transport.detail}`);
  if (diagnostic.enforcement.expected) parts.push(`expected=${diagnostic.enforcement.expected}`);
  if (effective) parts.push(`effective=${effective}`);
  if (diagnostic.enforcement.sourcePath) parts.push(`source=${diagnostic.enforcement.sourcePath}`);
  if (diagnostic.enforcement.reason) parts.push(`reason=${diagnostic.enforcement.reason}`);
  return parts.join(" · ");
}

function diagnosticVerdict(diagnostic: FrontDoorPermissionDiagnostic): string {
  if (diagnostic.transport.state !== "healthy") return `TRANSPORT_${diagnostic.transport.state.toUpperCase()}`;
  if (diagnostic.cwdRead.state !== "visible") return `CWD_READ_${diagnostic.cwdRead.state.toUpperCase()}`;
  if (diagnostic.commandPath.state !== "available") return `COMMAND_PATH_${diagnostic.commandPath.state.toUpperCase()}`;
  if (diagnostic.enforcement.state === "drift") return "PERMISSION_DRIFT";
  return "UNKNOWN_EFFECTIVE";
}

async function defaultLaunchTui(): Promise<number> {
  const entry = resolveTuiPath(import.meta.dirname);
  if (!entry) throw new Error("mission-control TUI is not installed (no tui/dist/main.js next to this CLI)");
  const client = new DaemonClient();
  await client.assertLocalOwner();
  return await new Promise<number>((resolve, reject) => {
    const sharedKernel = envValue(process.env, "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME") === "operator-human@kernel";
    const child = spawn(process.execPath, [entry, ...(sharedKernel ? ["--instance", "kernel"] : [])], { stdio: "inherit", env: { ...process.env,
      OPENRIG_URL: client.baseUrl,
      OPENRIG_TUI_CLI_ENTRY: path.join(import.meta.dirname, "bin-wrapper.js"),
      OPENRIG_TUI_CLI_IDENTITY: `${BUILD_INFO.semver ?? "version unstamped"} · ${BUILD_INFO.commit ?? "commit unstamped"}${BUILD_INFO.dirty === true ? " · dirty" : ""}` } });
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const stopChild = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    const cleanup = () => {
      process.off("exit", stopChild);
      for (const signal of signals) process.off(signal, forward);
    };
    process.once("exit", stopChild);
    for (const signal of signals) process.on(signal, forward);
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("exit", (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

/**
 * The OWNED mission-control path, factored out so `rig tui` is a true ALIAS (not a
 * mirror) of what bare `rig` does: probe the daemon, then either launch the TUI and
 * exit with its code, or print the friendly first-impression degrade. Shared by
 * runFrontDoor (bare `rig`) and the `tui` subcommand — one launch path, no duplication.
 */
export async function openMissionControl(io: FrontDoorIo = {}): Promise<void> {
  const err = io.err ?? ((l: string) => process.stderr.write(l + "\n"));
  const exit = io.exit ?? ((c: number) => process.exit(c));
  const probe = io.probeDaemon ?? probeFrontDoor;
  const launch = io.launchTui ?? defaultLaunchTui;

  const probeResult = normalizeProbe(await probe());
  // The daemon-DOWN / not-reachable states are EXACTLY what the crash-cart TUI exists to render — bare
  // `rig` with the daemon down must reach the cockpit, not exit (BLOCKER 1: the whole conductor is
  // unreachable from its entry point otherwise). So when the transport is not healthy (connect → down,
  // timeout → unverified), LAUNCH the TUI: its own `rig crash-cart --json` probe makes the honest
  // confirmed-down vs unverified distinction and renders the cockpit or the cannot-verify screen.
  // A diagnostic with a HEALTHY transport (daemon UP but cwd/command/permission drift) is normally a
  // genuine first-impression degrade — keep the concise diagnostic + exit. The narrow exception is a
  // Codex sandbox observation gap: named profiles deliberately remain unresolved and an adopted
  // generation can briefly have no launch observation. Neither is evidence of drift, and blocking the
  // read-only control plane on that missing evidence makes the TUI unreachable from healthy managed
  // seats. Claude also keeps native enforcement unknown: a valid emitted mode and readable, valid
  // settings permit the view without claiming native enforcement. Invalid rules/settings still block.
  const launchObservationGap = probeResult.state === "diagnostic"
    && probeResult.diagnostic.transport.state === "healthy"
    && probeResult.diagnostic.cwdRead.state === "visible"
    && probeResult.diagnostic.commandPath.state === "available"
    && probeResult.diagnostic.enforcement.state === "unknown"
    && (
      (probeResult.diagnostic.enforcement.axis === "sandbox" && (
        probeResult.diagnostic.enforcement.reason === "named_profile_unresolved"
        || probeResult.diagnostic.enforcement.reason === "applied_launch_unknown"
      ))
      || (probeResult.diagnostic.enforcement.axis === "permission"
        && probeResult.diagnostic.enforcement.reason === "native_permission_effect_unverified"
        && probeResult.diagnostic.configuration?.comparison === "aligned"
        && probeResult.diagnostic.configuration.reason === "emitted_launch_arguments")
    );
  const shouldLaunchTui =
    probeResult.state === "ready"
    || (probeResult.state === "diagnostic" && probeResult.diagnostic.transport.state !== "healthy")
    || launchObservationGap;
  if (!shouldLaunchTui) {
    for (const line of USAGE_LINES) err(line);
    err("");
    err(`runtime posture: ${diagnosticVerdict(probeResult.diagnostic)}`);
    err(renderDiagnostic(probeResult.diagnostic));
    exit(1);
    return;
  }
  try {
    const code = await launch();
    exit(code);
  } catch (e) {
    // first-impression degrade: the message, never the stack
    for (const line of USAGE_LINES) err(line);
    err("");
    err(`mission control could not start: ${e instanceof Error ? e.message : String(e)}`);
    exit(1);
  }
}

/**
 * Returns true when the front door OWNED the invocation (TUI launched or a
 * degrade message printed + exit requested); false to fall through to the
 * normal commander program (args present, or a non-TTY stream).
 */
export async function runFrontDoor(argv: readonly string[], io: FrontDoorIo = {}): Promise<boolean> {
  if (argv.length > 2) return false; // any arg → the normal CLI, unchanged
  const stdinIsTTY = io.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = io.stdoutIsTTY ?? process.stdout.isTTY === true;
  if (!stdinIsTTY || !stdoutIsTTY) return false; // script involved → usage path, fast exit

  await openMissionControl(io);
  return true;
}
