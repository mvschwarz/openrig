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
function nativeGrantStep(session: string, key: string, receivedKey: string, runId: string, generation: string, scope: ActivityGrantScope): string {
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
      + `$ErrorActionPreference = 'Continue'\n`
      + `${psmux(["set-environment", "-t", target, receivedKey, "1"])} 2>$null\n`
      + `$ErrorActionPreference = 'Stop'\n`
      + `} else { [Console]::Error.WriteLine('Context reporting unavailable for this launch.') }\n`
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

/** The session environment name that acknowledges a context credential's delivery. */
export function contextGrantReceivedKey(grantId: string): string {
  return `OPENRIG_CONTEXT_GRANT_RECEIVED_${grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
}

/** The session environment name carrying a grant's bootstrap credential, before the launch shell reads and
 *  removes it. Kept alive while a late identity is pending (a shell that hasn't run yet still needs it); the
 *  late bind's own judgment is what bounds how long a never-consumed one can stay in the tmux session. */
export function runGrantBootstrapKey(grantId: string): string {
  return `OPENRIG_RUN_GRANT_${grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
}

/** Judge a kept context credential's delivery before a late identity binds it.
 *
 *  The acknowledgement the launch shell writes is the durable record of delivery: present means the
 *  credential reached the runner, absent means it never did. Because it is durable, a delivered grant
 *  keeps its acknowledgement across any number of passes - only a revocation clears it, so a later pass
 *  can never read a delivered grant as undelivered. An unreadable acknowledgement is not evidence either
 *  way, so the grant is kept.
 *
 *  Scoped to the current occupant's generation: a staged successor's own pending grant is judged only once it
 *  is itself the occupant (at or after cutover), never against an incumbent session that was never meant to
 *  hold its acknowledgement. */
export async function judgeContextGrantDelivery(db: Database.Database, tmux: Pick<TmuxAdapter, "getSessionEnv" | "unsetSessionEnv">,
  nodeId: string, session?: string): Promise<"delivered" | "not_delivered" | "unknown"> {
  const grants = new ActivityGrantStore(db);
  const generation = new SessionRegistry(db).currentOccupantTenure(nodeId)?.generationUuid;
  const pending = generation ? grants.pendingContextGrantsForNode(nodeId, generation) : grants.pendingContextGrantsForNode(nodeId);
  if (pending.length === 0) return "delivered";
  const sessionName = session ?? grants.sessionNameForNode(nodeId);
  if (!sessionName) return "unknown";
  let revoked = false;
  for (const grant of pending) {
    const key = contextGrantReceivedKey(grant.grantId);
    let acknowledged: string | undefined;
    try { acknowledged = await tmux.getSessionEnv(sessionName, key); }
    catch { return "unknown"; }
    if (acknowledged === undefined) {
      grants.revoke({ grantId: grant.grantId }, "credential_not_received");
      revoked = true;
      try { await tmux.unsetSessionEnv(sessionName, key); } catch { /* optional cleanup cannot undo the judgment */ }
      // Never delivered: the launch shell never got to read and remove its own bootstrap key, so this is
      // the bounded cleanup that keeps a never-consumed one from staying in the tmux session indefinitely.
      try { await tmux.unsetSessionEnv(sessionName, runGrantBootstrapKey(grant.grantId)); } catch { /* same: best-effort */ }
    }
  }
  return revoked ? "not_delivered" : "delivered";
}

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
    const key = runGrantBootstrapKey(grant.grantId);
    // The launch shell acknowledges the delivery once it has read and removed the private
    // value. A credential that never arrived cannot be bound later, so the acknowledgement
    // is positive evidence: its absence, once the harness is ready, means it never arrived.
    const receivedKey = contextGrantReceivedKey(grant.grantId);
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
        if (tmux.isNativeWindows) return prepareWindowsLaunch(command, nativeGrantStep(session, key, receivedKey, runId, grant.generation, scope));
        // The exact session, with a final ":" so tmux doesn't split a name at a "." (adapters/tmux-server.ts exactTarget).
        const target = shellQuote(`=${session}:`);
        // No eval: token text is treated only as data. Disable tracing before reading the private value.
        if (scope === "context_report") {
          const contextScript = `set +x; if _openrig_grant=$(tmux show-environment -t ${target} ${key} 2>/dev/null) && `
            + `case "$_openrig_grant" in ${key}=oag_*) true;; *) false;; esac && tmux set-environment -t ${target} -r ${key} 2>/dev/null; then `
            + `OPENRIG_CONTEXT_REPORT_TOKEN=\${_openrig_grant#*=}; OPENRIG_CONTEXT_REPORT_RUN_ID=${shellQuote(runId)}; `
            + `export OPENRIG_CONTEXT_REPORT_TOKEN OPENRIG_CONTEXT_REPORT_RUN_ID; `
            // A retry here is immediate, never blocking exec: one transient tmux failure shouldn't make a
            // genuinely-delivered credential's durable evidence (the ack) disagree with the delivery itself.
            + `(tmux set-environment -t ${target} ${receivedKey} 1 2>/dev/null || tmux set-environment -t ${target} ${receivedKey} 1 2>/dev/null) || :; `
            + `else printf '%s\\n' 'Context reporting unavailable for this launch.' >&2; fi; `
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
        // A late identity means the delivery is still undecided: the shell may not have run
        // yet. The grant stays, and the acknowledgement is left in place for the late bind to judge.
        const keepForLateIdentity = !ok && opts?.identityUnconfirmed === true && scope === "context_report";
        // A delivered context credential's acknowledgement is its durable record, so a successful launch keeps
        // it; only a grant settled by revocation drops it, which bounds the env to one live ACK per live grant.
        const clearAcknowledgement = async () => {
          if (scope !== "context_report") return;
          try { await tmux.unsetSessionEnv(session, receivedKey); } catch { /* optional cleanup cannot undo dispatch */ }
        };
        try {
          const currentGeneration = ok ? registry.currentOccupantTenure(binding.nodeId)?.generationUuid : undefined;
          // A ready harness implies its launch shell ran, so the delivery acknowledgement is
          // positive evidence: present means the credential arrived, absent means it never did.
          // An unreadable one is neither: it is not evidence of non-delivery, so it cannot revoke.
          let acknowledged: boolean | undefined;
          try { acknowledged = (await tmux.getSessionEnv(session, receivedKey)) !== undefined; } catch { acknowledged = undefined; }
          if (keepForLateIdentity) {
            // Nothing is decided here; the late-identity bind judges the acknowledgement.
          } else if (acknowledged === false && scope === "context_report") {
            grants.revoke({ grantId: grant.grantId }, "credential_not_received");
            await clearAcknowledgement();
          } else if (!ok || (currentGeneration !== predecessorGeneration && currentGeneration !== generation)) {
            grants.revoke({ grantId: grant.grantId }, "launch_failed_or_uncertain");
            await clearAcknowledgement();
          }
        } finally {
          // A late identity means the wrap script may not have run yet: clearing the bootstrap key here,
          // before that shell gets its one chance to read it, would make a genuinely-delivered credential
          // look never-received. Leave it for the launch shell (whenever it runs) or the late bind's own
          // bounded cleanup (judgeContextGrantDelivery) to remove, not this settle.
          if (!keepForLateIdentity) {
            // Also retry cleanup when the launch shell continued without the private value.
            try { await tmux.unsetSessionEnv(session, key); } catch { /* optional cleanup cannot undo dispatch */ }
          }
        }
      },
    };
  };
}
