import { Command } from "commander";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { answerShowsAction, isPlanAnswer, notAPlanMessage, planSupportRefusal } from "../launch-plan-guard.js";
import { resolveRigHandle } from "../rig-handle.js";

type LaunchResponse = {
  ok: boolean;
  rigId?: string;
  nodeId?: string;
  logicalId?: string;
  sessionName?: string;
  error?: string;
  message?: string;
  code?: string;
  launched?: Array<{ nodeId: string; logicalId: string; status: string; error?: string }>;
  held?: Array<{ nodeId: string; logicalId: string; reason: string }>;
  alreadyRunning?: Array<{ nodeId: string; logicalId: string }>;
  failedTargets?: Array<{ nodeId: string; logicalId: string; reason: string }>;
  targetNodes?: Array<{ nodeId: string; logicalId: string; permission?: { summary?: string } }>;
  snapshotSelection?: { snapshotId: string; kind: string; createdAt: string; ageMs: number; mode: "explicit" | "automatic"; rationale: string; newerUsableAlternative: unknown };
  nonTargetEffects?: { mode: "unchanged" | "detach_and_hold"; reason: string | null; affected: unknown[] };
  planOnly?: boolean;
  // A `--seats` name more than one seat answers to: not launched, with the seats it could mean.
  ambiguousSeats?: Array<{ seat: string; candidates: Array<{ logicalId: string; sessionName: string | null }>; message: string }>;
  // OPR.0.4.3.28 correction — non-blocking launch warnings (e.g. liveness_probe_unknown: launched
  // despite a failed tmux liveness probe). Surfaced as human output WITHOUT a non-zero exit.
  warnings?: string[];
};

// OPR.0.4.3.20 FR-7 — a launched-entry status that means NO session is running (the
// operator must act). These are NOT successful launches — never print "Launched" for
// them; exit non-zero. Mirrors the daemon's NON_RUNNING_LAUNCH_STATUSES.
const NON_RUNNING_LAUNCH_STATUSES = new Set(["awaiting-decision", "attention_required", "failed", "left_attached"]);
export function launchStatusRunning(status: string): boolean {
  return !NON_RUNNING_LAUNCH_STATUSES.has(status);
}

const SINGLE_SEAT_PLAN_MODE_ERROR = "this daemon can't preview a single-seat launch; upgrade or restart it, or preview the subset with --seats <seat>";

function printSnapshotSelection(selection: LaunchResponse["snapshotSelection"]): void {
  if (!selection) return;
  console.log(`Snapshot: ${selection.snapshotId} (${selection.kind}, ${selection.mode}, age ${Math.round(selection.ageMs / 1000)}s)`);
  console.log(`Selection: ${selection.rationale}`);
  const newer = selection.newerUsableAlternative as { snapshotId?: string; kind?: string } | null;
  if (newer?.snapshotId) console.log(`Newer usable alternative: ${newer.snapshotId}${newer.kind ? ` (${newer.kind})` : ""}`);
}

/** A rig name that matches more than one active rig stops before any request: it would fail as "not found" anyway,
 *  and the candidates let the person re-run with the right id. */
function refuseAmbiguousRig(handle: string, ids: string[], json: boolean | undefined, host?: string, count = ids.length): void {
  const fact = `'${handle}' matches ${count} rigs${host ? ` on host ${host}` : ""}.`;
  const consequence = "Nothing was launched.";
  const action = `Re-run with the specific rig id: ${ids.join("  |  ")}`;
  if (json) console.log(JSON.stringify({ ok: false, code: "rig_ambiguous", error: { fact, consequence, action, candidates: ids } }));
  else {
    console.error(`Error: ${fact}`);
    console.error(`  ${consequence}`);
    console.error(`  ${action}`);
  }
  process.exitCode = 1;
}

/** Build the launch command, allowing local launches that start seats a longer wait than previews. */
export function launchCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("launch")
    .description("Launch a node in a running rig, unless it's already running")
    .addHelpText("after", "\nA running node is left as it is. For a fresh occupant in a running seat, use\n`rig seat launch <seat> --fresh --stop --reason <why>` (`--plan` previews it).");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rig>", "Rig name or ID")
    .argument("[nodeRef]", "Node logical ID or node ID (single target)")
    .option("--seats <ids>", "Comma-separated logical IDs for subset launch")
    .option("--hold-reason <reason>", "Reason for holding non-target seats")
    .option("--snapshot-id <id>", "Use this exact restore-usable snapshot")
    .option("--keep-model <model>", "With one seat and --snapshot-id: launch on this model (the one its original process ran) for this launch only; the seat's saved model is unchanged")
    .option("--retry-startup-from <member-file>", "Retry a stopped first start that failed during projection, using its original member fragment")
    .option("--rig-root <path>", "Original absolute source root for --retry-startup-from")
    .option("--plan", "Show restore selection and non-target effects without mutation; does not preview first start of a never-started materialized seat")
    .option("--json", "JSON output")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .action(async (rigHandle: string, nodeRef: string | undefined, opts: { json?: boolean; holdReason?: string; seats?: string; host?: string; snapshotId?: string; keepModel?: string; plan?: boolean; retryStartupFrom?: string; rigRoot?: string }) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly.
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDeps();
      const keepModel = opts.keepModel?.trim();
      // A daemon from before --keep-model ignores it and launches the seat's usual model, so a launched seat whose result
      // reports no kept model is said out loud; the launch itself stands.
      const reportUnkeptModel = (ok: boolean, data: unknown) => {
        const launched = (data as { launched?: Array<{ keptModel?: unknown }> } | null | undefined)?.launched ?? [];
        if (keepModel && ok && launched.length > 0 && !launched.some((seat) => seat.keptModel)) {
          console.warn(`Warning: the daemon didn't report a kept model, so the seat may be on its usual model; a daemon older than --keep-model ignores the option.`);
        }
      };
      if (opts.keepModel !== undefined
        && (!keepModel || !nodeRef || !opts.snapshotId || opts.seats || opts.plan || opts.retryStartupFrom || opts.rigRoot)) {
        console.error("--keep-model needs a model id, one seat and --snapshot-id; it doesn't combine with --seats, --plan or --retry-startup-from.");
        process.exitCode = 1;
        return;
      }
      let retryBody: { retryStartupFrom: { member: Record<string, unknown>; rigRoot: string } } | undefined;
      if (opts.retryStartupFrom || opts.rigRoot) {
        if (!nodeRef || !opts.retryStartupFrom || !opts.rigRoot || !isAbsolute(opts.rigRoot) || opts.seats || opts.snapshotId || opts.plan || opts.holdReason) {
          console.error("First-start retry requires one node, --retry-startup-from and an absolute --rig-root; it cannot combine with snapshot/subset/plan options.");
          process.exitCode = 1;
          return;
        }
        try {
          const { parse } = await import("yaml");
          const parsed = parse(readFileSync(opts.retryStartupFrom, "utf8"));
          const member = parsed?.member ?? parsed;
          if (!member || typeof member !== "object" || Array.isArray(member) || parsed.edges || member.edges) throw new Error("Supply a single member fragment without edges; retry preserves existing topology.");
          retryBody = { retryStartupFrom: { member, rigRoot: opts.rigRoot } };
        } catch (error) {
          console.error(`Cannot read retry member: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
      }

      const trimmedNodeRef = nodeRef?.trim();
      const isSingleNodePlan = Boolean(opts.plan && trimmedNodeRef && !opts.seats);

      if (opts.plan && opts.seats !== undefined) {
        const rawSeats = opts.seats.split(",").map((s) => s.trim()).filter(Boolean);
        if (rawSeats.length === 0) {
          console.error("--seats requires a non-empty comma-separated list of seat IDs");
          process.exitCode = 1;
          return;
        }
      }
      if (isSingleNodePlan && opts.holdReason) {
        console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
        process.exitCode = 1;
        return;
      }
      if (opts.plan && !trimmedNodeRef && !opts.seats) {
        console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
        process.exitCode = 1;
        return;
      }

      // The rig is named by its id or by its name; resolution runs once, after the input checks, right before the
      // request. An exact id wins (archived rigs included), then one active rig of that name. A missing handle or a
      // lookup that can't be read keeps today's path: the handle goes to the daemon as an id.
      let rigId = rigHandle;
      let rigLabel = rigHandle;
      // Set when the handle matched a rig's name: `rig seat launch` resolves `<logicalId>@<rig name>` within that rig.
      let rigName: string | undefined;

      if (opts.host) {
        const { runRemoteHttpOp, lookupRemoteRigId } = await import("../remote-host-ops.js");
        const seatList = opts.seats
          ? opts.seats.split(",").map((s) => s.trim()).filter(Boolean)
          : (isSingleNodePlan && trimmedNodeRef ? [trimmedNodeRef] : []);
        let body: unknown;
        let route: "subset" | "single";
        if (seatList.length > 0) {
          route = "subset";
          body = {
            seats: seatList,
            ...(opts.holdReason ? { holdReason: opts.holdReason } : {}),
            ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts.plan ? { plan: true } : {}),
            ...(isSingleNodePlan ? { nonTargetMode: "unchanged" } : {}),
          };
        } else if (nodeRef) {
          if (opts.holdReason) {
            console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
            process.exitCode = 1;
            return;
          }
          if (opts.plan) {
            console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
            process.exitCode = 1;
            return;
          }
          route = "single";
          body = retryBody ?? (opts.snapshotId ? { snapshotId: opts.snapshotId, ...(keepModel ? { keepModel } : {}) } : {});
        } else {
          console.error("Either a node reference or --seats is required for launch --host");
          process.exitCode = 1;
          return;
        }
        if (opts.plan) {
          const host = opts.host;
          let readError: string | undefined;
          const refusal = await planSupportRefusal(async (path) => {
            const read = await runRemoteHttpOp(host, "GET", path, undefined, deps, {});
            if (!read.ok) readError = read.error;
            return read.ok ? read.data : undefined;
          });
          if (refusal) {
            console.error(`Host ${host}: ${refusal}${readError ? ` (version read: ${readError})` : ""}`);
            process.exitCode = 1;
            return;
          }
        }
        // After the plan-support check, so a plan the daemon can't honour costs no lookup.
        const lookup = await lookupRemoteRigId(opts.host, rigHandle, deps);
        if (lookup.kind === "ambiguous") {
          refuseAmbiguousRig(rigHandle, lookup.ids, opts.json, opts.host, lookup.count);
          return;
        }
        if (lookup.kind === "resolved") rigId = lookup.rigId;
        const apiPath = route === "subset"
          ? `/api/rigs/${encodeURIComponent(rigId)}/nodes/launch-subset`
          : `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(nodeRef!)}/launch`;
        const result = await runRemoteHttpOp(opts.host, "POST", apiPath, body, deps, opts);
        reportUnkeptModel(result.ok && (result.data as { ok?: unknown } | undefined)?.ok === true, result.data);
        const notAPlan = Boolean(opts.plan && !isPlanAnswer(result.data) && answerShowsAction(result.ok, result.data));
        if (notAPlan) {
          console.error(`Host ${opts.host}: ${notAPlanMessage(opts.host)}`);
          process.exitCode = 1;
        }
        const singleNodePlanModeMismatch = Boolean(
          isSingleNodePlan &&
          result.ok &&
          isPlanAnswer(result.data) &&
          (result.data as { nonTargetEffects?: { mode?: string } }).nonTargetEffects?.mode !== "unchanged"
        );
        if (singleNodePlanModeMismatch) {
          console.error(`Host ${opts.host}: ${SINGLE_SEAT_PLAN_MODE_ERROR}`);
          process.exitCode = 1;
        }
        if (opts.json) {
          console.log(JSON.stringify(result));
          if (!result.ok || notAPlan || singleNodePlanModeMismatch) process.exitCode = 1;
        } else if (singleNodePlanModeMismatch) {
          // Handled via stderr and exit code
        } else if (notAPlan && result.ok) {
          console.error(JSON.stringify(result.data, null, 2));
        } else if (result.ok) {
          console.log(JSON.stringify(result.data, null, 2));
        } else {
          console.error(`Error on host ${opts.host}: ${result.error}`);
          process.exitCode = 1;
        }
        return;
      }

      const client = await getClient(deps);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const seatList = opts.seats
        ? opts.seats.split(",").map((s) => s.trim()).filter(Boolean)
        : (isSingleNodePlan && trimmedNodeRef ? [trimmedNodeRef] : []);

      const resolveLocalRig = async (): Promise<boolean> => {
        // A rig list that can't be matched (it throws on a malformed entry) keeps the raw handle, like a failed read.
        const resolution = await resolveRigHandle(client, rigHandle).catch(() => ({ kind: "passthrough" as const, handle: rigHandle }));
        if (resolution.kind === "ambiguous") {
          refuseAmbiguousRig(rigHandle, resolution.ids, opts.json);
          return false;
        }
        if (resolution.kind === "resolved") {
          rigId = resolution.id;
          if (resolution.byName) {
            rigLabel = `${rigHandle} (${resolution.id})`;
            rigName = rigHandle;
          }
        }
        return true;
      };

      if (seatList.length > 0) {
        const body: { seats: string[]; holdReason?: string; snapshotId?: string; plan?: boolean; nonTargetMode?: "unchanged" | "detach_and_hold" } = { seats: seatList };
        if (opts.holdReason) body.holdReason = opts.holdReason;
        if (opts.snapshotId) body.snapshotId = opts.snapshotId;
        if (isSingleNodePlan) body.nonTargetMode = "unchanged";
        if (opts.plan) {
          let readError: string | undefined;
          const refusal = await planSupportRefusal(async (path) => {
            try {
              const read = await client.get<unknown>(path);
              if (read.status !== 200) readError = `HTTP ${read.status}`;
              return read.status === 200 ? read.data : undefined;
            } catch (err) {
              readError = (err as Error).message;
              return undefined;
            }
          });
          if (refusal) {
            console.error(`${refusal}${readError ? ` (version read: ${readError})` : ""}`);
            process.exitCode = 1;
            return;
          }
          body.plan = true;
        }
        if (!(await resolveLocalRig())) return;
        const res = await client.post<LaunchResponse>(`/api/rigs/${encodeURIComponent(rigId)}/nodes/launch-subset`, body,
          opts.plan ? undefined : { timeoutMs: 120_000 });
        const notAPlan = Boolean(opts.plan && !isPlanAnswer(res.data) && answerShowsAction(res.status >= 200 && res.status < 300, res.data));
        if (notAPlan) {
          console.error(notAPlanMessage());
          process.exitCode = 1;
        }
        const singleNodePlanModeMismatch = Boolean(
          isSingleNodePlan &&
          res.data?.planOnly &&
          res.data?.nonTargetEffects?.mode !== "unchanged"
        );
        if (singleNodePlanModeMismatch) {
          console.error(SINGLE_SEAT_PLAN_MODE_ERROR);
          process.exitCode = 1;
        }
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (res.status >= 400 || notAPlan || singleNodePlanModeMismatch) process.exitCode = 1;
          return;
        }
        if (singleNodePlanModeMismatch) {
          return;
        }
        if (notAPlan) {
          console.error(JSON.stringify(res.data, null, 2));
          return;
        }
        const printAmbiguous = () => { for (const seat of res.data.ambiguousSeats ?? []) console.error(seat.message); };
        if (opts.plan && res.data.planOnly) {
          console.log("Plan only; no changes made.");
          printSnapshotSelection(res.data.snapshotSelection);
          // Each target and the permission this launch will start it with (--json has the whole account).
          if (res.data.targetNodes?.length) console.log("Targets:");
          for (const target of res.data.targetNodes ?? []) {
            console.log(`  ${target.logicalId}${target.permission?.summary ? `: ${target.permission.summary}` : ""}`);
          }
          console.log(`Non-target effect: ${res.data.nonTargetEffects?.mode ?? "unavailable"}`);
          for (const node of res.data.nonTargetEffects?.affected ?? []) {
            const affected = node as { logicalId?: string; reason?: string };
            console.log(`  ${affected.logicalId ?? "unknown"}: ${affected.reason ?? "unspecified"}`);
          }
          printAmbiguous();
          return;
        }
        // Hard failure (no per-seat result to render — e.g. rig_not_found): error + exit.
        if (!res.data.launched && !res.data.held && !res.data.alreadyRunning) {
          console.error(res.data.error ?? res.data.message ?? `Launch failed (HTTP ${res.status})`);
          printAmbiguous();
          process.exitCode = 1;
          return;
        }
        // OPR.0.4.3.20 FR-7 — only actually-running restore outcomes are "Launched".
        // A seat that landed awaiting-decision / attention_required / failed is NOT
        // launched (no session running) — print it honestly + exit non-zero.
        const launchedAll = res.data.launched ?? [];
        printSnapshotSelection(res.data.snapshotSelection);
        const running = launchedAll.filter((n) => launchStatusRunning(n.status));
        const needsDecision = launchedAll.filter((n) => !launchStatusRunning(n.status));
        const heldIds = (res.data.held ?? []).map((n) => `${n.logicalId} (${n.reason})`).join(", ");
        if (running.length) console.log(`Launched: ${running.map((n) => n.logicalId).join(", ")}`);
        if (heldIds) console.log(`Held: ${heldIds}`);
        // Launch saw only a live session not proved to be a bare shell: the pane is kept, and no agent is proven running there.
        if (res.data.alreadyRunning?.length) {
          console.log(`Not relaunched, live session (its agent isn't proven running): ${res.data.alreadyRunning.map((n) => n.logicalId).join(", ")}`);
        }
        // OPR.0.4.3.28 correction — proceed-with-warning: print non-blocking launch warnings (e.g.
        // liveness_probe_unknown) WITHOUT setting a non-zero exit.
        for (const w of res.data.warnings ?? []) console.warn(`Warning: ${w}`);
        for (const n of needsDecision) {
          console.error(`  ${n.logicalId}: ${n.status}${n.error ? ` — ${n.error}` : ""}`);
        }
        if (needsDecision.length > 0) process.exitCode = 1;
        if (res.data.failedTargets?.length) {
          console.error(`Failed (liveness unknown): ${res.data.failedTargets.map((n) => n.logicalId).join(", ")}`);
          process.exitCode = 1;
        }
        if ((res.data as Record<string, unknown>).unmatchedIds && ((res.data as Record<string, unknown>).unmatchedIds as string[]).length > 0) {
          console.error(`Unmatched seats (not found): ${((res.data as Record<string, unknown>).unmatchedIds as string[]).join(", ")}`);
          process.exitCode = 1;
        }
        if (res.data.ambiguousSeats?.length) {
          printAmbiguous();
          process.exitCode = 1;
        }
        return;
      }

      if (!nodeRef) {
        console.error("Provide a node logical ID or use --seats <a,b> for subset launch");
        process.exitCode = 1;
        return;
      }
      if (opts.plan) {
        console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
        process.exitCode = 1;
        return;
      }
      if (opts.holdReason) {
        console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
        process.exitCode = 1;
        return;
      }

      if (!(await resolveLocalRig())) return;
      const body: Record<string, unknown> = retryBody ?? {};
      if (opts.snapshotId) body.snapshotId = opts.snapshotId;
      if (keepModel) body.keepModel = keepModel;

      const res = await client.post<LaunchResponse>(`/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(nodeRef)}/launch`, body, { timeoutMs: 120_000 });
      reportUnkeptModel(res.status < 400 && res.data.ok === true, res.data);
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.status >= 400) process.exitCode = 1;
        return;
      }

      if (res.status >= 400 || !res.data.ok) {
        console.error(res.data.error ?? res.data.message ?? `Launch failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      const logicalId = res.data.logicalId ?? nodeRef;
      printSnapshotSelection(res.data.snapshotSelection);
      // OPR.0.4.3.28 correction — proceed-with-warning: print non-blocking launch warnings (e.g.
      // liveness_probe_unknown) WITHOUT setting a non-zero exit.
      const printLaunchWarnings = () => {
        for (const w of res.data.warnings ?? []) console.warn(`Warning: ${w}`);
      };
      if (res.data.code === "already_running" || (res.data.alreadyRunning && res.data.alreadyRunning.length > 0)) {
        console.log(`Node ${logicalId} has a live session in rig ${rigLabel}, so it wasn't relaunched. Its agent isn't proven running.`);
        console.log(`For a fresh occupant: rig seat launch ${rigName ? `${logicalId}@${rigName}` : logicalId} --fresh --stop --reason "<why>"`);
        printLaunchWarnings();
        return;
      }
      const sessionSuffix = res.data.sessionName ? ` (${res.data.sessionName})` : "";
      console.log(`Launched node ${logicalId} in rig ${rigLabel}${sessionSuffix}`);
      printLaunchWarnings();
    });

  return cmd;
}
