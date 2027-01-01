import type { LifecycleDeps, StartOptions } from "./daemon-lifecycle.js";
import type { PreflightResult } from "./system-preflight.js";

/** What a `rig daemon start` with no flags starts the daemon with, from this home's config: also what `rig daemon restart`
 *  and `rig daemon startup on|off` use when they start it. */
export async function configStartOptions(): Promise<StartOptions> {
  const { ConfigStore } = await import("./config-store.js");
  const { resolveBindIntent } = await import("./daemon-lifecycle.js");
  const configStore = new ConfigStore();
  const config = configStore.resolve();
  // The inherited routing host is not bind intent. Read the file layer directly
  // so OPENRIG_HOST cannot hide a declaration (#5009); only a file-selected host
  // or OPENRIG_BIND_HOST selects an explicit bind.
  const host = resolveBindIntent({
    flagHost: undefined,
    envBindHost: process.env["OPENRIG_BIND_HOST"],
    fileConfigHost: configStore.resolveFileValue("daemon.host") as string | undefined,
  }).host;
  return {
    port: config.daemon.port,
    host,
    db: config.db.path,
    transcriptsEnabled: config.transcripts.enabled,
    transcriptsPath: config.transcripts.path,
    workspaceRoot: config.workspace.root,
    contextRoot: config.context.root,
    skillsRoot: config.skills.root,
    topologyRoot: config.topology.root,
    readinessWaitSeconds: config.daemon.startReadinessWaitSeconds,
  };
}

/** The configuration and preflight shared by local command auto-starts. */
export async function prepareDaemonAutoStart(
  deps: LifecycleDeps,
  preflightExec?: (cmd: string) => Promise<string>,
): Promise<{ options: StartOptions; preflight: PreflightResult }> {
  const { ConfigStore } = await import("./config-store.js");
  const { SystemPreflight } = await import("./system-preflight.js");
  const { execSync } = await import("node:child_process");
  const { OPENRIG_DIR, getDaemonStatus } = await import("./daemon-lifecycle.js");
  const options = await configStartOptions();
  const preflight = await new SystemPreflight({
    exec: preflightExec ?? (async (cmd: string) =>
      execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] })),
    configStore: new ConfigStore(),
    getDaemonStatus: () => getDaemonStatus(deps),
    openrigHome: OPENRIG_DIR,
  }).run({ host: options.host });
  return { preflight, options };
}
