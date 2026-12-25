import { Command } from "commander";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard, fetchSelfHostId } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, hostDisplayTarget } from "../host-registry.js";
import { emitCrossHostError, emitRemoteHttpFailure } from "../cross-host-cli-helpers.js";
import { loadCrossHostNetworkView, resolveCrossHostTarget } from "../cross-host-target.js";
import { resolveLocalDaemonUrl } from "./send.js";
import { runRemoteHttpOp } from "../remote-host-ops.js";

export interface TranscriptDeps extends StatusDeps {
  /** Test seam: inject a registry loader so no real ~/.openrig is touched. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
}

export function transcriptCommand(depsOverride?: TranscriptDeps): Command {
  const cmd = new Command("transcript").description("Read agent transcript output");
  const getDeps = (): TranscriptDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .argument("<session>", "Session name (e.g. dev-impl@my-rig)")
    .option("--tail <lines>", "Show last N lines (default: 50)", "50")
    .option("--grep <pattern>", "Search for lines matching pattern (regex)")
    .option("--host <id>", "Read from a remote host declared in ~/.openrig/hosts.yaml (http hosts only — CLI-direct to the remote daemon's transcript routes)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  rig transcript dev-impl@my-rig --tail 100
  rig transcript dev-impl@my-rig --grep "decision|architecture"
  rig transcript dev-impl@my-rig --json
  rig transcript --host vps-b dev-impl@my-rig --tail 100
  rig transcript dev-impl@my-rig@vps-b --grep "handoff"

--host reads the transcript from a remote host declared in
~/.openrig/hosts.yaml, CLI-direct against that daemon's shipped transcript
routes (http-registered hosts, e.g. pair-registered; an ssh-registered host
fails with the structured transport-requirement error). Output shape is the
origin's, verbatim. A session pod-seat@rig@location names the seat at a
machine, as rig send reads it: this machine, the registered host whose machine
id the location is, else the host with that name (and the result says which
machine that is). --host names a registered host directly (explicit --host >
the address > persisted selection).`)
    .addHelpText("after", `
Thin output for a CLAUDE seat almost always means the seat runs Claude Code's
fullscreen renderer, which draws to the terminal ALTERNATE screen and emits no
scrollback — so tmux capture-pane, and therefore this command, see almost
nothing. OpenRig launches Claude seats with CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
by default (classic renderer, native scrollback). A thin transcript means the
seat predates that default or was launched with
OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 — relaunch it to restore scrollback.`)
    .action(async (session: string, opts: { tail?: string; grep?: string; host?: string; json?: boolean }) => {
      // OPR.0.4.6.MH4 C2 — cross-host observe: explicit --host > the
      // `agent@rig@host` target sugar > the persisted host selection
      // (resolveEffectiveHost). The local path below is byte-untouched.
      const explicitHost = opts.host;
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDeps();

      // A host-qualified target reads this machine's self-host id (as send does) and, only when its location
      // or its network part needs them, its network bindings, from the local daemon. A plain target reads neither.
      const qualified = session.split("@").length > 2;
      const localDaemonUrl = qualified ? await resolveLocalDaemonUrl(deps) : undefined;
      const selfHostId = localDaemonUrl ? await fetchSelfHostId(deps.lifecycleDeps, localDaemonUrl) : undefined;
      const targetResolution = await resolveCrossHostTarget(session, explicitHost, deps.hostRegistryLoader, selfHostId, undefined,
        localDaemonUrl ? () => loadCrossHostNetworkView(deps.clientFactory(localDaemonUrl)) : undefined, "Reached");
      if (!targetResolution.ok) {
        console.error(targetResolution.error);
        process.exitCode = 1;
        return;
      }
      session = targetResolution.target;
      const crossHostHint = targetResolution.hint;
      if (targetResolution.warning) console.error(targetResolution.warning);
      if (targetResolution.notice) console.error(targetResolution.notice);
      // A target qualified with this machine's own id is read here, whatever host is selected.
      opts.host = targetResolution.localHost ? undefined : explicitHost ?? targetResolution.sugarHost ?? opts.host;

      // --grep takes precedence over --tail when both given
      const pattern = opts.grep;
      const useGrep = pattern !== undefined;
      const tailLines = parseInt(opts.tail ?? "50", 10);
      // The tail route reads a missing or non-positive count as 50.
      const requestedLines = Number.isNaN(tailLines) || tailLines < 1 ? 50 : tailLines;
      const apiPath = useGrep
        ? `/api/transcripts/${encodeURIComponent(session)}/grep?pattern=${encodeURIComponent(pattern)}`
        : `/api/transcripts/${encodeURIComponent(session)}/tail?lines=${requestedLines}`;

      // --- Cross-host path (CLI-direct GET to the remote daemon's shipped
      // transcript routes — the SAME paths the local path builds, origin
      // shape verbatim; read-class deadline; daemon untouched). ---
      if (opts.host) {
        await runCrossHostTranscript(opts.host, apiPath, useGrep, requestedLines, opts, deps, crossHostHint);
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);

      if (!daemonStatusGuard(status, { json: opts.json })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      const res = await client.get<Record<string, unknown>>(apiPath);

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        const error = (res.data as Record<string, unknown>)["error"] as string | undefined;
        console.error(error ?? `Transcript request failed (HTTP ${res.status})`);
        // MH-4 §4 loud-failure hint: 3-part-shaped target, unregistered suffix.
        if (crossHostHint) console.error(`hint: ${crossHostHint}`);
        process.exitCode = 1;
        return;
      }

      renderTranscript(res.data, useGrep, requestedLines);
    });

  return cmd;
}

/**
 * OPR.0.4.6.MH4 C2 — cross-host transcript over http, CLI-DIRECT to the
 * remote daemon's shipped GET /api/transcripts/:session/tail | /grep
 * (zero daemon-side changes; the MH-2 read-through PATTERN, one hop from
 * the bearer-capable CLI). An ssh-registered host surfaces runRemoteHttpOp's
 * structured transport error — never a silent wrong-transport attempt.
 */
async function runCrossHostTranscript(
  hostId: string,
  apiPath: string,
  useGrep: boolean,
  requestedLines: number,
  opts: { json?: boolean },
  deps: TranscriptDeps,
  hint?: string,
): Promise<void> {
  // Resolve the host in the caller (the send/capture pattern) so an unknown
  // host surfaces as the SAME `unknown-host` step class across all four
  // verbs, and the banner carries the display target uniformly.
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", hint ? `${resolved.error} (${hint})` : resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  const result = await runRemoteHttpOp(hostId, "GET", apiPath, undefined, deps, {});

  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
      result,
      ...(!result.ok && hint ? { hint } : {}),
    }));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    emitRemoteHttpFailure(host.id, hostDisplayTarget(host), result, false, hint);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  renderTranscript((result.data ?? {}) as Record<string, unknown>, useGrep, requestedLines);
}

/** One renderer, two callers — the remote output shape is the origin's,
 *  so local and cross-host reads render identically. */
function renderTranscript(data: Record<string, unknown>, useGrep: boolean, requestedLines: number): void {
  if (useGrep) {
    const matches = data["matches"] as string[] | undefined;
    if (matches && matches.length > 0) {
      for (const line of matches) {
        console.log(line);
      }
    } else {
      console.log("No matches found.");
    }
  } else {
    const content = data["content"] as string | undefined;
    let printed = 0;
    let returned = 0;
    if (content) {
      // Print each line via console.log for consistent capture in tests and terminal
      const lines = content.split("\n");
      // console.log supplies the final newline; keep every other empty line.
      if (lines.at(-1) === "") lines.pop();
      returned = lines.length;
      for (const line of lines) {
        console.log(line);
        if (line) printed++;
      }
    }
    // OPR.0.5.3.1 item 4 — point-of-use hint: a near-empty transcript for a Claude
    // seat almost always means the fullscreen renderer (alternate screen → no
    // scrollback). Emit to stderr so it never pollutes the content on stdout. A transcript that returned
    // every line asked for isn't thin, however small the --tail.
    if (printed <= THIN_TRANSCRIPT_LINES && returned < requestedLines) emitThinTranscriptHint(printed);
  }
}

/** Line count at or below which a transcript is treated as suspiciously thin. */
const THIN_TRANSCRIPT_LINES = 5;

function emitThinTranscriptHint(printed: number): void {
  console.error(
    `note: only ${printed} line(s) captured. For a CLAUDE seat this usually means the ` +
      `fullscreen renderer (alternate screen emits no scrollback). OpenRig launches Claude ` +
      `seats with CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 by default; a thin transcript means ` +
      `the seat predates that or has OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 — relaunch it.`,
  );
}
