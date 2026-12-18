import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { shellQuote } from "../adapters/shell-quote.js";
import type { NodeBinding } from "./runtime-adapter.js";
import { ActivityGrantStore, type ActivityGrantScope } from "./activity-grants.js";
import { SessionRegistry } from "./session-registry.js";
import { powershellQuote, prepareWindowsLaunch } from "../adapters/windows-launch.js";
import { daemonTmuxAttachCommand, daemonTmuxServerArgs } from "../adapters/tmux-server.js";
import { bindNativeSessionName } from "./terminal/native-session-name.js";

/** The native counterpart of wrap's shell step, run by the pane's PowerShell inside the structured launch: read and
 *  remove the private key through psmux, then put the token into the runner's environment only. The step names the
 *  key, never the token; a failed read or removal starts the runner with its existing reporting, as on POSIX. */
function nativeGrantStep(session: string, key: string, unreceivedKey: string, runId: string, generation: string, scope: ActivityGrantScope): string {
  const target = `=${bindNativeSessionName(session).physical}:`;
  const psmux = (args: string[]) => "& " + [...daemonTmuxAttachCommand(), ...daemonTmuxServerArgs(), ...args].map(powershellQuote).join(" ");
  if (scope === "context_report") {
    return `$ErrorActionPreference = 'Continue'\n`
      + `$openrigGrant = @(${psmux(["show-environment", "-t", target, key])} 2>$null)\n$openrigGrantRead = $LASTEXITCODE\n`
      + `${psmux(["set-environment", "-t", target, "-r", key])} 2>$null\n$openrigGrantRemoved = $LASTEXITCODE\n`
      + `$ErrorActionPreference = 'Stop'\n`
      + `if ($openrigGrantRead -eq 0 -and $openrigGrantRemoved -eq 0 -and $openrigGrant.Count -eq 1 -and ([string]$openrigGrant[0]).StartsWith(${powershellQuote(`${key}=oag_`)})) {\n`
      + `$openrigStart.EnvironmentVariables['OPENRIG_CONTEXT_REPORT_TOKEN'] = ([string]$openrigGrant[0]).Substring(${key.length + 1})\n`
      + `$openrigStart.EnvironmentVariables['OPENRIG_CONTEXT_REPORT_RUN_ID'] = ${powershellQuote(runId)}\n`
      + `} else { ${psmux(["set-environment", "-t", target, unreceivedKey, "1"])} 2>$null\n`
      + `[Console]::Error.WriteLine('Context reporting unavailable for this launch.') }\n`
      + `Remove-Variable openrigGrant`;
  }
  // Windows PowerShell stops on a native command's stderr under 'Stop'; these reads report through their exit codes.
  return `$ErrorActionPreference = 'Continue'\n$openrigStart.EnvironmentVariables.Remove('OPENRIG_RUN_ID')\n`
    + `$openrigGrant = @(${psmux(["show-environment", "-t", target, key])} 2>$null)\n$openrigGrantRead = $LASTEXITCODE\n`
    + `${psmux(["set-environment", "-t", target, "-r", key])} 2>$null\n$openrigGrantRemoved = $LASTEXITCODE\n`
    + `$ErrorActionPreference = 'Stop'\n`
    + `if ($openrigGrantRead -eq 0 -and $openrigGrantRemoved -eq 0 -and $openrigGrant.Count -eq 1 -and ([string]$openrigGrant[0]).StartsWith(${powershellQuote(`${key}=oag_`)})) {\n`
    + `$openrigStart.EnvironmentVariables['OPENRIG_ACTIVITY_HOOK_TOKEN'] = ([string]$openrigGrant[0]).Substring(${key.length + 1})\n`
    + `$openrigStart.EnvironmentVariables['OPENRIG_RUN_ID'] = ${powershellQuote(runId)}\n`
    + `$openrigStart.EnvironmentVariables['OPENRIG_OCCUPANT_GENERATION'] = ${powershellQuote(generation)}\n`
    + `} else { [Console]::Error.WriteLine('Run-bound reporting unavailable; using existing install-token reporting.') }\n`
    + `Remove-Variable openrigGrant`;
}

export interface RunnerGrantLaunch {
  readonly grantId: string;
  readonly generation: string;
  readonly scope: ActivityGrantScope;
  wrap(command: string): string;
  dispatched(): void;
  finish(ok: boolean, opts?: { identityUnconfirmed?: boolean }): Promise<void>;
}
export type RunnerGrantIssuer = (binding: NodeBinding, runtime: string, runId: string, runner: number, scope?: ActivityGrantScope) => Promise<RunnerGrantLaunch>;

/** Shared by actual Pi/community launch owners. The token crosses only tmux's private environment channel;
 * the typed command carries an unpredictable environment KEY, never its value. The runner's shell consumes and
 * removes that key before exec. Neither a failed await nor a later readiness result may revoke a successor. */
export function runnerGrantIssuer(db: Database.Database, tmux: Pick<TmuxAdapter, "getPanePid" | "setSessionEnv" | "unsetSessionEnv" | "getSessionEnv" | "isNativeWindows">): RunnerGrantIssuer {
  return async (binding, runtime, runId, runner, scope = "runner") => {
    const session = binding.tmuxSession, pane = binding.tmuxPane;
    if (!session || !pane) throw new Error("Runner authority needs a concrete launch pane.");
    // sendShellCommand stages the payload through /bin/sh for non-POSIX pane shells too.
    // The private bootstrap itself names /bin/sh; it must not narrow the existing parent-shell support.
    const panePid = await tmux.getPanePid(pane);
    if (!panePid) throw new Error("Runner authority needs a concrete launch process.");
    const registry = new SessionRegistry(db), grants = new ActivityGrantStore(db);
    const predecessorGeneration = registry.currentOccupantTenure(binding.nodeId)?.generationUuid;
    const generation = binding.launchGeneration ?? predecessorGeneration;
    if (!generation) throw new Error("Runner authority needs the reserved launch generation.");
    const row = db.prepare("SELECT id FROM sessions WHERE node_id=? AND session_name=? ORDER BY id DESC LIMIT 1")
      .get(binding.nodeId, session) as { id: string } | undefined;
    // An explicitly staged successor has no managed row until cutover.
    const grant = grants.issue({ nodeId: binding.nodeId, generation, issuedBy: "runner-launch", scope,
      run: { runId, ...(registry.currentOccupantTenure(binding.nodeId)?.generationUuid === generation && row ? { sessionId: row.id } : {}),
        binding: { runtime, runner, pane, panePid } } });
    const key = `OPENRIG_RUN_GRANT_${grant.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    // The launch shell sets this when it could not read the private value. A credential that never arrived cannot be
    // bound later, so the marker outlives the grant's own key and is read once, at finish().
    const unreceivedKey = `OPENRIG_CONTEXT_GRANT_UNRECEIVED_${grant.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    try { await tmux.setSessionEnv(session, key, grant.token); }
    catch {
      try { grants.revoke({ grantId: grant.grantId }, "credential_distribution_failed"); }
      finally {
        try { await tmux.unsetSessionEnv(session, key); } catch { /* private write may have succeeded before failing */ }
      }
      throw new Error("Runner credential distribution failed; no runner started.");
    }
    return {
      grantId: grant.grantId,
      generation: grant.generation,
      scope,
      wrap(command) {
        if (tmux.isNativeWindows) return prepareWindowsLaunch(command, nativeGrantStep(session, key, unreceivedKey, runId, grant.generation, scope));
        // The exact session, with a final ":" so tmux doesn't split a name at a "." (adapters/tmux-server.ts exactTarget).
        const target = shellQuote(`=${session}:`);
        // No eval: token text is treated only as data. Disable tracing before reading the private value.
        if (scope === "context_report") {
          const contextScript = `set +x; if _openrig_grant=$(tmux show-environment -t ${target} ${key} 2>/dev/null) && `
            + `case "$_openrig_grant" in ${key}=oag_*) true;; *) false;; esac && tmux set-environment -t ${target} -r ${key} 2>/dev/null; then `
            + `OPENRIG_CONTEXT_REPORT_TOKEN=\${_openrig_grant#*=}; OPENRIG_CONTEXT_REPORT_RUN_ID=${shellQuote(runId)}; `
            + `export OPENRIG_CONTEXT_REPORT_TOKEN OPENRIG_CONTEXT_REPORT_RUN_ID; `
            + `else tmux set-environment -t ${target} ${unreceivedKey} 1 2>/dev/null || :; tmux set-environment -t ${target} -r ${key} 2>/dev/null || :; printf '%s\\n' 'Context reporting unavailable for this launch.' >&2; fi; `
            + `unset _openrig_grant; exec ${command}`;
          return `/bin/sh -c ${shellQuote(contextScript)}`;
        }
        const script = `set +x; unset OPENRIG_RUN_ID; if _openrig_grant=$(tmux show-environment -t ${target} ${key} 2>/dev/null) && `
          + `case "$_openrig_grant" in ${key}=oag_*) true;; *) false;; esac && tmux set-environment -t ${target} -r ${key} 2>/dev/null; then `
          + `OPENRIG_ACTIVITY_HOOK_TOKEN=\${_openrig_grant#*=}; OPENRIG_RUN_ID=${shellQuote(runId)}; OPENRIG_OCCUPANT_GENERATION=${shellQuote(grant.generation)}; `
          + `export OPENRIG_ACTIVITY_HOOK_TOKEN OPENRIG_RUN_ID OPENRIG_OCCUPANT_GENERATION; `
          + `else tmux set-environment -t ${target} -r ${key} 2>/dev/null || :; printf '%s\\n' 'Run-bound reporting unavailable; using existing install-token reporting.' >&2; fi; `
          + `unset _openrig_grant; exec ${command}`;
        return `/bin/sh -c ${shellQuote(script)}`;
      },
      dispatched() {
        const currentGeneration = registry.currentOccupantTenure(binding.nodeId)?.generationUuid;
        if (currentGeneration !== predecessorGeneration && currentGeneration !== generation) {
          throw new Error("Runner launch selection changed during dispatch; authority was refused.");
        }
        if (!grants.activate(grant.grantId) && registry.isOccupantGenerationRegistered(binding.nodeId, generation)) {
          throw new Error("Runner launch binding changed during dispatch; authority was refused.");
        }
      },
      async finish(ok, opts) {
        // A staged readiness result can arrive after another cutover. It owns only this issued grant.
        try {
          const currentGeneration = ok ? registry.currentOccupantTenure(binding.nodeId)?.generationUuid : undefined;
          // The launch shell could not read the private value: the credential never arrived, so there is nothing to
          // bind later and no reason to keep the grant standing.
          let unreceived = false;
          try { unreceived = (await tmux.getSessionEnv(session, unreceivedKey)) !== undefined; } catch { /* an unreadable marker is not evidence of a failure */ }
          if (unreceived) {
            grants.revoke({ grantId: grant.grantId }, "credential_not_received");
          } else {
            // A late identity (#4551) can still bind a running harness's credential.
            const keepForLateIdentity = !ok && opts?.identityUnconfirmed === true && scope === "context_report";
            if (!keepForLateIdentity && (!ok || (currentGeneration !== predecessorGeneration && currentGeneration !== generation))) {
              grants.revoke({ grantId: grant.grantId }, "launch_failed_or_uncertain");
            }
          }
        } finally {
          // Also retry cleanup when the launch shell continued without the private value.
          try { await tmux.unsetSessionEnv(session, key); } catch { /* optional cleanup cannot undo dispatch */ }
          try { await tmux.unsetSessionEnv(session, unreceivedKey); } catch { /* optional cleanup cannot undo dispatch */ }
        }
      },
    };
  };
}
