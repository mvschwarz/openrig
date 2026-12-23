import { resolve, isAbsolute } from "node:path";
import { statSync } from "node:fs";
import { Command } from "commander";
import { normalizeWorkflowScope, WorkflowScopeError } from "@openrig/daemon/workflow-scope";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { followInstance } from "./workflow-follow.js";
import {
  type AttentionRollup,
  composeAttentionRollup,
  renderInstanceList,
  renderInstanceShow,
  renderGraphRevision,
  renderProjectAction,
  renderStatus,
  renderTraceTree,
} from "./workflow-render.js";
import { describeDaemonRejection, formatThreePart } from "./workflow-errors.js";

/**
 * `rig workflow` — daemon-native Workflow Runtime (PL-004 Phase D).
 *
 * Backed by `/api/workflow`. Operates only via the daemon HTTP API.
 *
 * Per PRD § L4 Workflow Runtime: workflow specs are markdown/YAML
 * authoritative, daemon caches a read-through copy. Owner-as-author
 * + workflow-as-transactional-scribe: owner closure + next-qitem
 * projection happen in the SAME daemon transaction. Lost handoffs
 * are impossible by design.
 */

export interface WorkflowDeps extends StatusDeps {}

async function withClient<T>(
  deps: WorkflowDeps,
  fn: (client: DaemonClient) => Promise<T>,
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status)) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

function printResult(json: boolean, body: unknown, status: number): void {
  if (json) {
    console.log(JSON.stringify(body));
  } else if (status >= 400) {
    // WF3 FR-5: named daemon rejections render the house what/why/fix
    // 3-part in human mode; unrecognized bodies keep the raw-JSON
    // fallback. --json (above) stays the RAW body byte-identically;
    // exit codes below are unchanged.
    const rejection = describeDaemonRejection(body);
    if (rejection) {
      for (const line of formatThreePart(rejection)) process.stderr.write(`${line}\n`);
    } else {
      console.log(JSON.stringify(body, null, 2));
    }
    // A refused operation on a known instance also says what the instance is now, whether its owner was told, and what to do.
    printRefusalAnswer(json, status, body);
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

// release-0.3.2 slice 01 GA polish — every mutating workflow command
// ends with a 3-line what/state/next summary in human mode so the
// operator doesn't have to grep the raw JSON for the outcome. JSON
// mode keeps the daemon response verbatim — agent consumers parse
// the structured body, not the human summary.
export interface OutcomeSummary {
  what: string;
  state: string;
  next: string;
}

// release-0.3.2 slice 01 BC repair — runtime validator for the
// project --exit enum. TypeScript types don't enforce at runtime;
// without this guard `--exit banana` would forward to the daemon
// transactional-scribe surface. Match the same 3-part error shape
// used elsewhere in the slice.
export const PROJECT_EXIT_KINDS = ["handoff", "waiting", "done", "failed"] as const;
export type ProjectExitKind = (typeof PROJECT_EXIT_KINDS)[number];

export function isProjectExitKind(value: unknown): value is ProjectExitKind {
  return typeof value === "string" && (PROJECT_EXIT_KINDS as readonly string[]).includes(value);
}

function emit3PartError(json: boolean, fact: string, consequence: string, action: string): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: { fact, consequence, action } }, null, 2));
  } else {
    process.stderr.write(`Error: ${fact}\n${consequence}\n${action}\n`);
  }
  process.exitCode = 1;
}

export function printOutcomeSummary(json: boolean, status: number, summary: OutcomeSummary | null): void {
  if (json || !summary || status >= 400) return;
  console.log("");
  console.log(`  what:  ${summary.what}`);
  console.log(`  state: ${summary.state}`);
  console.log(`  next:  ${summary.next}`);
}

/** A refused operation on a known instance: the instance as committed, whether its owner was told, and the supported
 *  next action. Human mode, on stderr beside the refusal; --json keeps the daemon body (which carries the same fields). */
export function printRefusalAnswer(json: boolean, status: number, body: unknown): void {
  if (json || status < 400 || typeof body !== "object" || body === null) return;
  const answer = body as {
    committedState?: { status?: string; version?: number } | null;
    nextAction?: { command?: string } | null;
    ownerNotice?: { message?: string } | null;
  };
  if (!answer.ownerNotice?.message) return;
  if (answer.committedState?.status) {
    process.stderr.write(`Instance as committed: ${answer.committedState.status} (version ${answer.committedState.version ?? "?"}); the refused request did not change it.\n`);
  }
  process.stderr.write(`Owner notice: ${answer.ownerNotice.message}\n`);
  if (answer.nextAction?.command) process.stderr.write(`Next: ${answer.nextAction.command}\n`);
}

/** After a route or resume, the packet's close may need --evidence-ref or acceptance flags; workflow show prints its exact command. */
function ownerAdvancesLine(who: string, instanceId: string, packetId: string | undefined): string {
  return `${who} advances with the action rig workflow show ${instanceId} prints for packet ${packetId ?? "<packet>"} (it carries any --evidence-ref or acceptance flags the step needs)`;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// OPR.0.4.6.FAC1 (arch ruling 2026-07-07): instantiate-time advisories
// (currently the spec-default-target.rig degrade-to-unbound notice) MUST
// be LOUD. Always write to STDERR — even in --json mode the structured
// body already carries `advisories`, but an operator piping stdout to a
// consumer still needs to see the warning, so it lands on stderr in both
// modes. Non-fatal: never sets a non-zero exit code.
export function printWorkflowAdvisories(advisories: string[] | undefined): void {
  if (!advisories || advisories.length === 0) return;
  for (const line of advisories) {
    process.stderr.write(`⚠ workflow advisory: ${line}\n`);
  }
}

/** The scope flags shared by `workflow instantiate` and `workflow run`, as the `scope` object the daemon takes. What the
 *  CLI can check without the daemon (id shapes, reserved or contradicting tags) is refused here as a usage error, using
 *  the daemon's own normalizer. The daemon checks the project catalog. An unknown project yields an advisory and an
 *  unscoped instance on the unkeyed route, or a scope error on a fresh keyed request. */
function workflowScopeBody(
  opts: { project?: string; mission?: string; slice?: string; tags?: string },
  command: { error: (message: string, options?: { code?: string }) => never },
) {
  const tags = opts.tags ? opts.tags.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
  const scope = {
    ...(opts.project ? { project: opts.project } : {}),
    ...(opts.mission ? { mission: opts.mission } : {}),
    ...(opts.slice ? { slice: opts.slice } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
  };
  if (Object.keys(scope).length === 0) return {};
  try {
    normalizeWorkflowScope(scope);
  } catch (err) {
    if (err instanceof WorkflowScopeError) command.error(`error: ${err.message} (${err.code})`, { code: "workflow.scope.invalid" });
    throw err;
  }
  return { scope };
}

/** True when the daemon created the instance but could not apply the scope that was sent. */
function scopeNotApplied(body: unknown): boolean {
  const fields = (body as { scopeIgnored?: { fields?: unknown } } | null | undefined)?.scopeIgnored?.fields;
  return Array.isArray(fields) && fields.includes("scope");
}

/** Preserve discovered workflow IDs while resolving explicit paths and local files. */
function resolveWorkflowSource(source: string): string {
  if (isAbsolute(source) || source.includes("/") || source.includes("\\")) return resolve(source);
  try {
    return statSync(source).isFile() ? resolve(source) : source;
  } catch {
    return source;
  }
}

export function workflowCommand(depsOverride?: WorkflowDeps): Command {
  const cmd = new Command("workflow").description(
    "Daemon-native Workflow Runtime — declarative spec + transactional-scribe step projection (PL-004 Phase D)",
  );
  const getDeps = (): WorkflowDeps =>
    depsOverride ?? {
      lifecycleDeps: realDeps(),
      clientFactory: (url: string) => new DaemonClient(url),
    };

  cmd
    .command("validate <specPath>")
    .description("Validate a workflow spec file in memory, without registering it (returns structured ok/error report)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  $ rig workflow validate workflows/release.workflow.md
  $ rig workflow validate ./my-spec.workflow.md --json | jq .ok
`)
    .action(async (specPath: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/workflow/validate", { specPath: resolve(specPath) });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("compile <missionPath>")
    .description("Compile project.yaml → mission.yaml → slice.yaml into an inspectable lifecycle graph (read-only)")
    .addHelpText("after", "\nInspect exceptionReadiness before failure: selected role, owning configuration field, current route or explicit missing/ambiguous/unavailable evidence. This advisory does not require every future role to be live. After correcting source for an existing run, use workflow revise and then workflow show to verify adoption.\n")
    .option("--operation-key <key>", "Opaque replay identity to include in the compilation")
    .option("--json", "JSON output for agents")
    .action(async (missionPath: string, opts: { operationKey?: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/workflow/compile", {
          missionPath: resolve(missionPath),
          operationKey: opts.operationKey,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("revise <instanceId>")
    .description("Compare authored and running lifecycle graphs; deliberately adopt compatible changes without replaying work")
    .option("--apply", "Apply the inspected compatible proposal (default is read-only)")
    .option("--expected-version <number>", "Instance version returned by inspection")
    .option("--expected-digest <sha256>", "Authored digest returned by inspection")
    .option("--operation-key <key>", "Stable revision identity from the inspected apply command")
    .option("--actor-session <session>", "Agent recording this decision")
    .option("--reason <text>", "Why the plan changed")
    .option("--json", "Complete comparison or receipt")
    .addHelpText("after", `
Start with: rig workflow revise <instance>
Inspection returns the exact apply command and recovery key. Compatible revisions preserve completed/live steps, required obligations and child custody. Restore a changed completed/live step and revise its unstarted successors; no blind abort/replay is required. Exception-routing changes apply to future occurrences only; existing exception obligations keep their owners. Ordinary roles and routing remain protected. After a timeout use rig workflow operation <key> or repeat the identical apply command: the recovered receipt lists any packets the revision projected, and a repeat projects nothing more.

An obsolete dependency can be removed from work that hasn't started: the preview lists each removed edge (dependency-removed), each required step whose required order it loosens (required-order-removed), and each unstarted step it makes ready (step-projected). The required steps themselves stay required. Applying projects each ready step once, through the same path as a closing prerequisite, and wakes its owner. A step with completed, live or failed work keeps its required order.

Examples:
  $ rig workflow revise WF01ABC
  $ rig workflow revise WF01ABC --json | jq '{status, changes, reasons, applyCommand}'

A mixed change is refused whole: one reason makes the proposal incompatible, and
nothing is adopted, not even its compatible parts. Say the mission source edits
completed step review and adds an unstarted step docs that waits on the
outstanding step ship:
  graph:    incompatible · authored input has not been adopted
  ...
    step-changed: review (objective)
    step-added: docs
    Step review already has completed, live or failed work. ...
Put review back as it was bound (likewise any removed required step, or a required
order removed from started work), keep docs, and inspect again. When it reads compatible, run the apply
line it prints, then rig workflow show WF01ABC to confirm the adoption.
`)
    .action(async (instanceId: string, opts: { apply?: boolean; expectedVersion?: string; expectedDigest?: string; operationKey?: string; actorSession?: string; reason?: string; json?: boolean }) => {
      if (opts.apply && (!opts.operationKey || !opts.expectedDigest || opts.expectedVersion === undefined || !opts.actorSession || !opts.reason)) {
        emit3PartError(opts.json ?? false, "The inspected revision identity and decision are required.", "No revision was sent.", "Run rig workflow revise " + instanceId + " and use its apply command.");
        return;
      }
      await withClient(getDeps(), async client => {
        const route = "/api/workflow/" + encodeURIComponent(instanceId) + "/revision";
        const res = opts.apply ? await client.post<unknown>(route, {
          expectedVersion: Number(opts.expectedVersion), expectedDigest: opts.expectedDigest,
          operationKey: opts.operationKey, actorSession: opts.actorSession, reason: opts.reason,
        }) : await client.get<unknown>(route);
        if (opts.json || opts.apply || res.status >= 400) printResult(opts.json ?? false, res.data, res.status);
        else for (const line of renderGraphRevision(res.data as Parameters<typeof renderGraphRevision>[0])) console.log(line);
        if (opts.apply) printOutcomeSummary(opts.json ?? false, res.status, {
          what: "Revision effect recorded or recovered under " + opts.operationKey,
          state: "Existing instance, completed results and frontier custody retained",
          next: "rig workflow operation " + opts.operationKey,
        });
      });
    });

  cmd
    .command("operation <key>")
    .description("Recover a keyed workflow creation or lifecycle revision, even after a lost response or source edit")
    .option("--json", "Complete original receipt and current instance")
    .action(async (key: string, opts: { json?: boolean }) => {
      await withClient(getDeps(), async client => {
        const res = await client.get<unknown>("/api/workflow/operations/" + encodeURIComponent(key));
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("instantiate-lifecycle <missionPath>")
    .description("Compile and instantiate an eligible lifecycle; recover a lost response with workflow operation <key>")
    .requiredOption("--operation-key <key>", "Opaque stable identity for exact replay")
    .requiredOption("--root-objective <text>", "Root objective for the run")
    .requiredOption("--created-by <session>", "Session creating the instance")
    .option("--entry-owner <session>", "Override the compiled entry owner")
    .option("--rig <name>", "Bind the instance to this rig")
    .option("--json", "JSON output for agents")
    .action(async (missionPath: string, opts: {
      operationKey: string;
      rootObjective: string;
      createdBy: string;
      entryOwner?: string;
      rig?: string;
      json?: boolean;
    }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          instance?: { instanceId?: string; status?: string };
          entryQitemId?: string;
          replayed?: boolean;
          compilation?: { compiledInputDigest?: string };
          advisories?: string[];
        }>("/api/workflow/instantiate-lifecycle", {
          missionPath: resolve(missionPath),
          operationKey: opts.operationKey,
          rootObjective: opts.rootObjective,
          createdBySession: opts.createdBy,
          entryOwnerSession: opts.entryOwner,
          targetRig: opts.rig,
        });
        printResult(opts.json ?? false, res.data, res.status);
        printWorkflowAdvisories(res.data?.advisories);
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `${res.data?.replayed ? "Replayed" : "Instantiated"} lifecycle ${opts.operationKey}`,
          state: `instance ${res.data?.instance?.instanceId ?? "?"}; entry ${res.data?.entryQitemId ?? "?"}; digest ${res.data?.compilation?.compiledInputDigest ?? "?"}`,
          next: `Inspect: rig workflow show ${res.data?.instance?.instanceId ?? "<instance>"}`,
        });
      });
    });

  cmd
    .command("instantiate <specPath>")
    .description("Create a workflow instance + entry-step qitem from a spec")
    .requiredOption("--root-objective <text>", "Root objective for the run")
    .option("--title <text>", "Short display title for this run's ordinary queue packets")
    .requiredOption("--created-by <session>", "Session creating the instance (canonical <member>@<rig>)")
    .option("--operation-key <key>", "Stable key for retry and recovery via workflow operation")
    .option("--entry-owner <session>", "Override default entry-step owner")
    .option("--rig <name>", "Bind the instance to this rig (overrides the spec's target.rig default; roles resolve to seats on this rig)")
    .option("--pod <name>", "Bind role selection and {pod} targets to a pod on the bound rig")
    .option("--project <id>", "Catalogued project stamped as project:<id> on every packet. An unknown project creates an UNSCOPED instance with an advisory on an unkeyed start. On a new --operation-key request, the daemon rejects an unknown project before creating an instance")
    .option("--mission <id>", "Mission this run works for; stamped as mission:<id> on every packet")
    .option("--slice <id>", "Slice this run works for; stamped as slice:<id> on every packet. They show on the slice's Queue tab when the Projects view is scoped to the same project, so pass --project too")
    .option("--tags <tags>", "Comma-separated tags stamped on every packet (composes with --project/--mission/--slice; workflow-owned tags are refused)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  $ rig workflow instantiate workflows/release.workflow.md \\
      --root-objective "Ship release-0.3.2" \\
      --created-by orch-lead@my-rig

  $ rig workflow instantiate ./my-spec.workflow.md \\
      --root-objective "Run dogfood" \\
      --created-by driver@my-rig \\
      --entry-owner qa@my-rig --json

  # packets show on slice 01-build's Queue tab in the Projects view
  $ rig workflow instantiate ./my-spec.workflow.md \\
      --root-objective "Build it" \\
      --created-by driver@my-rig \\
      --project my-project --mission m1 --slice 01-build --tags ticket-7
`)
    .action(async (specPath: string, opts: {
      rootObjective: string;
      title?: string;
      createdBy: string;
      operationKey?: string;
      entryOwner?: string;
      rig?: string;
      pod?: string;
      project?: string;
      mission?: string;
      slice?: string;
      tags?: string;
      json?: boolean;
    }, command: Command) => {
      const scopeBody = workflowScopeBody(opts, command);
      if (opts.operationKey !== undefined && !isAbsolute(specPath) && !specPath.includes("/") && !specPath.includes("\\")) {
        try {
          if (statSync(specPath).isFile()) {
            console.error(`For a keyed start, write the file path as ./${specPath}; this stays the same if the file later moves.`);
            process.exitCode = 1;
            return;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          instance?: { instanceId?: string; status?: string; boundRig?: string | null };
          entryQitemId?: string;
          entryOwnerSession?: string;
          advisories?: string[];
          error?: string;
        }>(opts.operationKey === undefined ? "/api/workflow/instantiate" : "/api/workflow/instantiate-keyed", {
          specPath: resolveWorkflowSource(specPath),
          rootObjective: opts.rootObjective,
          runTitle: opts.title,
          createdBySession: opts.createdBy,
          ...(opts.operationKey !== undefined ? { operationKey: opts.operationKey } : {}),
          entryOwnerSession: opts.entryOwner,
          targetRig: opts.rig,
          targetPod: opts.pod,
          ...scopeBody,
        });
        if (opts.operationKey !== undefined && res.status === 404 && !res.data?.error) {
          console.error("This daemon does not support keyed ordinary workflow starts. No unkeyed start was sent; upgrade the daemon.");
          process.exitCode = 1;
          return;
        }
        printResult(opts.json ?? false, res.data, res.status);
        printWorkflowAdvisories(res.data?.advisories);
        const body = res.data ?? {};
        const instanceId = asString(body.instance?.instanceId) ?? "(no instance id)";
        const entryPacketId = asString(body.entryQitemId);
        const owner = asString(body.entryOwnerSession) ?? opts.entryOwner ?? "(default from spec)";
        const boundRig = asString(body.instance?.boundRig ?? undefined);
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `Instantiated workflow from ${specPath} (instance ${instanceId})${scopeNotApplied(res.data) ? " WITHOUT the scope you asked for" : ""}`,
          state: `${body.instance?.status ?? "active"}${scopeNotApplied(res.data) ? "; UNSCOPED (scope not applied, see advisory above)" : ""}${boundRig ? `; bound to rig ${boundRig}` : ""}; entry packet ${entryPacketId ?? "pending"} owned by ${owner}`,
          next: entryPacketId
            ? `Inspect: rig workflow show ${instanceId} | Open packet: rig queue show ${entryPacketId}`
            : `Inspect: rig workflow show ${instanceId}`,
        });
      });
    });

  cmd
    .command("project")
    .description("Close a current packet AND project the next-step packet (transactional-scribe; one daemon transaction)")
    .requiredOption("--instance <id>", "Workflow instance id")
    .requiredOption("--current-packet <qitem-id>", "qitem being closed (must be on instance frontier)")
    .requiredOption("--exit <kind>", "Closure exit kind: handoff | waiting | done | failed")
    .option("--actor-session <session>", "Your session, only when it can't be derived from the caller (a managed seat's is): recorded as claimed")
    .option("--result-note <text>", "Closure result note (audit context)")
    .option("--evidence-ref <ref>", "Record attributed progress evidence; a changed reference resets an intentional-wait reminder")
    .option("--wait-for-proof <scope>", "For waiting: watch a slice proof scope through its current attention revision")
    .option("--blocked-on <ref>", "For waiting exits: blocker reference (qitem id, gate name)")
    .option("--next-owner <session>", "Override the owner of the next step without a gate, including one that depends on others (a gated step keeps its gate's owner); with more than one such step it fails with next_owner_ambiguous and writes nothing")
    .option("--acceptance-candidate <identity>", "Typed acceptance candidate identity (use with verdict and evidence-ref)")
    .option("--acceptance-verdict <verdict>", "Typed acceptance verdict (use with candidate and evidence-ref)")
    .option("--acceptance-evidence-ref <path>", "Typed acceptance evidence path (use with candidate and verdict)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  # handoff to the spec's default next step
  $ rig workflow project \\
      --instance WF01ABC \\
      --current-packet QITEM-123 \\
      --exit handoff \\
      --result-note "implementation green; ready for review"

  # close the run cleanly
  $ rig workflow project --instance WF01ABC --current-packet QITEM-9 \\
      --exit done

  # block on an external gate
  $ rig workflow project --instance WF01ABC --current-packet QITEM-4 \\
      --exit waiting \\
      --blocked-on "founder-gate-2"

  # also wait for the current outcome of a slice (no copied readiness)
  $ rig workflow project --instance WF01ABC --current-packet QITEM-4 \\
      --exit waiting \\
      --blocked-on QITEM-3 --wait-for-proof release-example/slices/01-build
`)
    .action(async (opts: {
      instance: string;
      currentPacket: string;
      exit: string;
      actorSession?: string;
      resultNote?: string;
      evidenceRef?: string;
      waitForProof?: string;
      blockedOn?: string;
      nextOwner?: string;
      acceptanceCandidate?: string;
      acceptanceVerdict?: string;
      acceptanceEvidenceRef?: string;
      json?: boolean;
    }) => {
      // HG-6 — runtime-validate the --exit enum BEFORE the daemon
      // call. TypeScript types are erased at runtime; without this
      // guard `--exit banana` would forward to the transactional
      // workflow surface.
      if (!isProjectExitKind(opts.exit)) {
        emit3PartError(
          Boolean(opts.json),
          `--exit must be one of ${PROJECT_EXIT_KINDS.join(" | ")} (got "${opts.exit}").`,
          "rig workflow project did not run; daemon was not contacted.",
          `Pass a valid exit kind. Example: --exit handoff.`,
        );
        return;
      }
      const exitKind: ProjectExitKind = opts.exit;
      if (opts.waitForProof && exitKind !== "waiting") {
        emit3PartError(Boolean(opts.json), "--wait-for-proof requires --exit waiting.", "No workflow state changed.", "Use a waiting exit and an exact slice proof scope.");
        return;
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        let attention: { scope: string; revision: string } | undefined;
        if (opts.waitForProof) {
          const proof = await client.get<{ attention?: { scope: string; revision: string } }>(`/api/proof?scope=${encodeURIComponent(opts.waitForProof)}`);
          if (proof.status >= 400) { printResult(Boolean(opts.json), proof.data, proof.status); return; }
          attention = proof.data?.attention;
          if (!attention) {
            emit3PartError(Boolean(opts.json), "The selected proof scope has no slice attention revision.", "No workflow state changed.", "Select a slice shown by rig proof show.");
            return;
          }
        }
        const res = await client.post<{
          closurePriorPacketId?: string;
          nextQitemId?: string | null;
          nextOwnerSession?: string | null;
          instance?: { status?: string };
          advisories?: string[];
        }>("/api/workflow/project", {
          instanceId: opts.instance,
          currentPacketId: opts.currentPacket,
          exit: exitKind,
          actorSession: opts.actorSession,
          resultNote: opts.resultNote,
          blockedOn: opts.blockedOn,
          closureEvidence: attention !== undefined || opts.evidenceRef !== undefined || opts.acceptanceCandidate !== undefined || opts.acceptanceVerdict !== undefined || opts.acceptanceEvidenceRef !== undefined
            ? {
                ...(attention ? { attention } : {}),
                ...(opts.evidenceRef !== undefined ? { evidence_ref: opts.evidenceRef } : {}),
                ...(opts.acceptanceCandidate !== undefined || opts.acceptanceVerdict !== undefined || opts.acceptanceEvidenceRef !== undefined ? { acceptance: {
                  candidate: opts.acceptanceCandidate,
                  verdict: opts.acceptanceVerdict,
                  evidence_ref: opts.acceptanceEvidenceRef,
                } } : {}),
              }
            : undefined,
          nextOwnerSession: opts.nextOwner,
        });
        printResult(opts.json ?? false, res.data, res.status);
        printWorkflowAdvisories(res.data?.advisories);
        const body = res.data ?? {};
        const closedId = asString(body.closurePriorPacketId) ?? opts.currentPacket;
        const nextId = asString(body.nextQitemId);
        const nextOwner = asString(body.nextOwnerSession) ?? opts.nextOwner ?? "(default from spec)";
        const status = body.instance?.status ?? (opts.exit === "done" ? "completed" : opts.exit === "failed" ? "failed" : "active");
        const whatTail = nextId ? ` and projected ${nextId} to ${nextOwner}` : (opts.exit === "done" ? " (instance done)" : "");
        const nextAction = nextId
          ? `Inspect: rig queue show ${nextId}`
          : (opts.exit === "done" || opts.exit === "failed")
            ? `Inspect: rig workflow show ${opts.instance}`
            : `Wait for upstream; rig workflow show ${opts.instance} to monitor`;
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `Closed ${closedId} (${opts.exit})${whatTail}`,
          state: `instance ${opts.instance} = ${status}`,
          next: nextAction,
        });
      });
    });

  cmd
    .command("list")
    .description("List workflow instances with optional exact filters")
    .option("--status <s>", "Filter by status (active | waiting | completed | failed | aborted)")
    .option("--project <id>", "Match the instance project")
    .option("--mission <id>", "Match the instance mission")
    .option("--slice <id>", "Match the instance slice")
    .option("--rig <name>", "Match the bound rig")
    .option("--name <workflow>", "Match the workflow name")
    .option("--tag <tag>", "Match a scope tag; repeat to require all tags", (tag: string, previous: string[]) => [...previous, tag], [])
    .option("--limit <n>", "Maximum matching instances (1-10000)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  $ rig workflow list
  $ rig workflow list --status active --json
  $ rig workflow list --status waiting | jq -r '.instances[].instanceId'
`)
    .action(async (opts: { status?: string; project?: string; mission?: string; slice?: string; rig?: string; name?: string; tag: string[]; limit?: string; json?: boolean }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      if (opts.status) params.set("status", opts.status);
      for (const field of ["project", "mission", "slice", "rig", "name", "limit"] as const) if (opts[field] !== undefined) params.set(field, opts[field]!);
      for (const tag of opts.tag) params.append("tag", tag);
      const qs = params.toString();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/workflow/list${qs ? `?${qs}` : ""}`);
        // WF3 FR-2: human mode renders the table; --json byte-identical (BR-2).
        if (opts.json || res.status >= 400) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const body = res.data as { instances?: unknown[] } | unknown[];
        const rows = (Array.isArray(body) ? body : body?.instances ?? []) as Parameters<typeof renderInstanceList>[0];
        for (const line of renderInstanceList(rows)) console.log(line);
      });
    });

  // List cached workflow_specs (NOT instances). The existing
  // `rig workflow list` lists instances; this is the complementary
  // surface for inspecting which specs are registered, including any
  // built-in starter(s) shipped at daemon startup.
  // Built-in rows display a `(built-in)` indicator in human output and
  // an `isBuiltIn: true` field in JSON output.
  cmd
    .command("specs")
    .description("List registered workflow specs; built-in starters tagged with (built-in)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  $ rig workflow specs
  $ rig workflow specs --json | jq '.specs[] | select(.isBuiltIn==false)'
`)
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<{ specs: Array<{
          name: string; version: string; purpose: string | null;
          targetRig: string | null; coordinationTerminalTurnRule: string;
          sourcePath: string; cachedAt: string; isBuiltIn: boolean;
        }> }>("/api/workflow/specs");
        if (opts.json) {
          printResult(true, res.data, res.status);
          return;
        }
        if (res.status >= 400) {
          printResult(false, res.data, res.status);
          return;
        }
        const rows = res.data.specs ?? [];
        if (rows.length === 0) {
          console.log("No workflow specs registered.");
          return;
        }
        // Compact human table — name, version, source, indicator.
        for (const row of rows) {
          const indicator = row.isBuiltIn ? " (built-in)" : "";
          console.log(`${row.name} v${row.version}${indicator}`);
          if (row.purpose) console.log(`  purpose: ${row.purpose.replace(/\n/g, " ").slice(0, 120)}`);
          console.log(`  source: ${row.sourcePath}`);
        }
      });
    });

  cmd
    .command("guidance <instanceId>")
    .description("Read current selected SDLC teaching, original intent and authored/bound provenance")
    .option("--packet <id>", "Select current packet custody when the frontier branches")
    .option("--component <id>", "Choose an effective selected component; never infer a process stage")
    .option("--full", "Expand complete relevant prose and selection; preserves authored caveats")
    .option("--json", "Structured guidance and source identities")
    .action(async (instanceId: string, opts: {packet?: string; component?: string; full?: boolean; json?: boolean}) => {
      await withClient(getDeps(), async client => {
        const query = new URLSearchParams();
        if (opts.packet) query.set("packet", opts.packet);
        if (opts.component) query.set("component", opts.component);
        if (opts.full) query.set("full", "true");
        const res = await client.get<{lines: string[]}>("/api/workflow/" + encodeURIComponent(instanceId) + "/guidance?" + query);
        if (opts.json || res.status >= 400) printResult(opts.json ?? false, res.data, res.status);
        else for (const line of res.data.lines) console.log(line);
      });
    });

  cmd
    .command("show <instanceId>")
    .description("Show current work, exception-owner readiness and existing exception obligations")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  $ rig workflow show WF01ABC
  $ rig workflow show WF01ABC --json | jq '{status, exceptionReadiness, exceptionObligations}'

Read exception ownership before failure. A defined ordinary role is not a selected
exception owner: follow exceptionReadiness.selection.source to the owning field.
Registered-human fallback, no-match and unavailable reads are distinct. After a
source correction, inspect workflow revise; compatible adoption changes future
exception routes only. Existing obligations keep their owners and evidence.
`)
    .action(async (instanceId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/workflow/${encodeURIComponent(instanceId)}`);
        // WF3 FR-2: human summary headed by the status line; --json byte-identical (BR-2).
        if (opts.json || res.status >= 400) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        for (const line of renderInstanceShow(res.data as Parameters<typeof renderInstanceShow>[0])) console.log(line);
      });
    });

  cmd
    .command("unregister [spec]")
    .description("Take a workflow spec out of the registry: <name> or <name>@<version>, or --prune-missing for versions whose file is gone")
    .option("--prune-missing", "Remove every registered version whose source file no longer exists (scoped to [spec] when given)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
A version that unfinished work (an active, waiting or resumable failed instance) is pinned to
is never removed; with --prune-missing it is retained, readable by that work but hidden from
the library, and a later prune removes it. A file still inside the workflows folder or the
built-in starters is kept, because the next scan registers it again: move or delete the file.
A file whose presence can't be checked (an access error, not "no such file") is kept and named.
An empty version (name@) is a usage error.

Examples:
  $ rig workflow unregister qa-probe
  $ rig workflow unregister pedido-do-board@1
  $ rig workflow unregister --prune-missing
  $ rig workflow unregister --prune-missing --json | jq '.removed[] | "\\(.name)@\\(.version) \\(.sourcePath)"'
`)
    .action(async (spec: string | undefined, opts: { pruneMissing?: boolean; json?: boolean }) => {
      if (!spec && !opts.pruneMissing) {
        console.error("Name a workflow spec (<name> or <name>@<version>) or pass --prune-missing.");
        process.exitCode = 1;
        return;
      }
      let name: string | undefined;
      let version: string | undefined;
      if (spec) {
        const at = spec.lastIndexOf("@");
        name = at > 0 ? spec.slice(0, at) : spec;
        version = at > 0 ? spec.slice(at + 1) : undefined;
      }
      if (version !== undefined && version.trim() === "") {
        console.error(`The version after @ is empty in "${spec}": use <name>@<version>, or <name> for every version.`);
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          removed?: Array<{ name: string; version: string; sourcePath: string }>;
          kept?: Array<{ name: string; version: string; sourcePath: string; reason: "pinned" | "scanned" | "unchecked" }>;
        }>("/api/workflow/specs/unregister", { name, version, pruneMissing: opts.pruneMissing === true });
        if (opts.json || res.status >= 400) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const removed = res.data.removed ?? [];
        const kept = res.data.kept ?? [];
        if (removed.length === 0 && kept.length === 0) console.log("Nothing to remove.");
        for (const row of removed) console.log(`removed  ${row.name}@${row.version}  ${row.sourcePath}`);
        for (const row of kept) {
          const why = row.reason === "pinned"
            ? "unfinished work is pinned to this version"
            : row.reason === "unchecked"
              ? "its file couldn't be checked (not ENOENT), so it isn't treated as missing"
              : "the file is still in a scanned folder; move or delete it";
          console.log(`kept     ${row.name}@${row.version}  ${row.sourcePath}  (${why})`);
        }
      });
    });

  cmd
    .command("trace <instanceId>")
    .description("Show one workflow instance + its append-only step trail (audit-only verdict)")
    .option("--full", "Return the complete step trail instead of the 50 most recent closures (trailCompleteness: complete)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
The default trail holds the 50 most recent closures; trailCompleteness says
"recent" when older ones were left out. --full asks the daemon for all of them.

Examples:
  $ rig workflow trace WF01ABC
  $ rig workflow trace WF01ABC --json | jq '.trail[] | {step, actor, exit}'
  $ rig workflow trace WF01ABC --full --json | jq '.trailCompleteness, (.trail | length)'
`)
    .action(async (instanceId: string, opts: { json?: boolean; full?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<{ instance?: unknown; reconciliation?: unknown; trail?: unknown[]; trailCompleteness?: string; frontier?: unknown[]; failures?: unknown[]; boundaryObligations?: unknown[]; unknowns?: string[] }>(
          `/api/workflow/${encodeURIComponent(instanceId)}/trace${opts.full ? "?full=true" : ""}`,
        );
        // WF3 FR-2: human mode renders the per-step tree (mini-req 2's
        // one-screen bar); --json byte-identical (BR-2).
        if (opts.json || res.status >= 400 || !res.data?.instance) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const instance = {
          ...(res.data.instance as Parameters<typeof renderTraceTree>[0]),
          reconciliation: res.data.reconciliation,
          frontierPackets: res.data.frontier,
          boundaryObligations: res.data.boundaryObligations,
          failureOccurrences: res.data.failures,
          unknowns: res.data.unknowns,
        } as Parameters<typeof renderTraceTree>[0];
        const trail = (res.data.trail ?? []) as Parameters<typeof renderTraceTree>[1];
        for (const line of renderTraceTree(instance, trail)) console.log(line);
        if (res.data.trailCompleteness === "recent") {
          console.log(`  (the ${trail.length} most recent closures; older ones left out - all of them: rig workflow trace ${instanceId} --full)`);
        }
      });
    });

  // OPR.0.4.6.WF1 FR-8 (G6): `continue` RELABELED to its real
  // inspector semantics. The wire has been a read-only frontier+trail
  // inspector since Phase D v1, but the label said "Mechanically
  // advance" and the summary printed "Advanced instance ..." — the
  // label-vs-wire lie dies here. A true mechanical advance would mint
  // a closure without the owner's truthful exit, violating
  // owner-as-author + BR-2 (project is the sole advance write path) —
  // arch-endorsed as architecture, not just wording.
  cmd
    .command("continue <instanceId>")
    .description("Inspect an instance's current frontier + step trail (read-only; advancing happens via 'rig workflow project')")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Read-only: reports where the instance is and how it got there so the
frontier owner can continue truthfully. To actually advance, the packet
OWNER closes it via:
  $ rig workflow project --instance <id> --current-packet <qitem> --exit <exit>

Examples:
  $ rig workflow continue WF01ABC
  $ rig workflow continue WF01ABC --json
`)
    .action(async (instanceId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          instance?: { status?: string; currentFrontier?: string[]; currentStepId?: string | null };
          trail?: unknown[];
          frontier?: Array<{
            packetId: string;
            stepId: string | null;
            ownerSession: string | null;
            queueState: string | null;
            blockedOn: string | null;
            targetedAction: "project" | "route" | "indeterminate";
            acceptance?: {
              candidate: string;
              verdicts: string[];
              evidence_ref: string;
            } | null;
          }>;
          failures?: Array<{
            occurrenceId: string;
            stepId: string;
            status: "unresolved" | "resolved";
            targetedAction: "resume" | "none";
          }>;
          unknowns?: string[];
        }>(`/api/workflow/${encodeURIComponent(instanceId)}/continue`, {});
        printResult(opts.json ?? false, res.data, res.status);
        const body = res.data ?? {};
        const status = body.instance?.status ?? "(unknown)";
        const frontier = body.instance?.currentFrontier ?? [];
        const trailLen = body.trail?.length ?? 0;
        const frontierRows = body.frontier ?? [];
        const unresolved = (body.failures ?? []).filter((failure) => failure.status === "unresolved");
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `Inspected instance ${instanceId} (read-only; no state changed)`,
          state: `status = ${status}; ${frontierRows.length} frontier packet(s); ${unresolved.length} unresolved failure(s); trail rows = ${trailLen}`,
          next: frontierRows.length === 1 && frontierRows[0]?.targetedAction !== "indeterminate"
            ? `The frontier owner advances packet ${frontierRows[0]!.packetId}: ${renderProjectAction(instanceId, frontierRows[0]!)}`
            : frontierRows.length > 1 || unresolved.length > 0
              ? `Choose the exact packet or failure occurrence shown by: rig workflow show ${instanceId}`
              : frontier.length > 0
                ? `Frontier binding is indeterminate; inspect: rig workflow show ${instanceId}`
                : `Terminal or empty frontier - see: rig workflow trace ${instanceId}`,
        });
      });
    });

  // OPR.0.4.6.WF3 FR-1 — the follow verbs. Two verbs, ONE renderer
  // (workflow-follow.ts). BR-1 verb honesty: `run` instantiates AND
  // follows; `watch` ONLY watches — neither advances a step (project
  // remains the sole advance path). Outcome-as-exit-code by default
  // (the kubectl choice): completed=0, workflow-failed=3 (distinct
  // from the shipped 1=4xx / 2=5xx transport codes), so
  // `rig workflow run … && next-thing` is honest in scripts.
  cmd
    .command("run <specPath>")
    .description("Instantiate a workflow AND follow it live to a terminal state (exit 0 completed / 3 failed or aborted)")
    .requiredOption("--root-objective <text>", "Root objective for the run")
    .option("--title <text>", "Short display title for this run's ordinary queue packets")
    .requiredOption("--created-by <session>", "Session creating the instance (canonical <member>@<rig>)")
    .option("--entry-owner <session>", "Override default entry-step owner")
    .option("--rig <name>", "Bind the instance to this rig (overrides the spec's target.rig default; roles resolve to seats on this rig)")
    .option("--pod <name>", "Bind role selection and {pod} targets to a pod on the bound rig")
    .option("--project <id>", "Catalogued project this run works for; stamped as project:<id> on every packet it creates. A project the daemon does not know creates the instance UNSCOPED, with an advisory naming it")
    .option("--mission <id>", "Mission this run works for; stamped as mission:<id> on every packet")
    .option("--slice <id>", "Slice this run works for; stamped as slice:<id> on every packet. They show on the slice's Queue tab when the Projects view is scoped to the same project, so pass --project too")
    .option("--tags <tags>", "Comma-separated tags stamped on every packet (composes with --project/--mission/--slice; workflow-owned tags are refused)")
    .option("--json", "Stream events as JSON lines for agents")
    .addHelpText("after", `
Streams each step event as it happens; exits when the workflow reaches
a terminal state. Exit codes: 0 = completed, 3 = workflow failed or aborted,
1/2 = transport errors (4xx/5xx). If the event stream drops, the
command reconnects, then degrades to polling — announced, never a
silent freeze.

Examples:
  $ rig workflow run workflows/release.workflow.md \\
      --root-objective "Ship it" --created-by orch-lead@my-rig
  $ rig workflow run ./spec.yaml --root-objective x --created-by a@b --json
`)
    .action(async (specPath: string, opts: {
      rootObjective: string;
      title?: string;
      createdBy: string;
      entryOwner?: string;
      rig?: string;
      pod?: string;
      project?: string;
      mission?: string;
      slice?: string;
      tags?: string;
      json?: boolean;
    }, command: Command) => {
      const scopeBody = workflowScopeBody(opts, command);
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          instanceId?: string;
          instance?: { instanceId?: string };
          advisories?: string[];
        }>("/api/workflow/instantiate", {
          specPath: resolveWorkflowSource(specPath),
          rootObjective: opts.rootObjective,
          runTitle: opts.title,
          createdBySession: opts.createdBy,
          entryOwnerSession: opts.entryOwner,
          targetRig: opts.rig,
          targetPod: opts.pod,
          ...scopeBody,
        });
        printWorkflowAdvisories(res.data?.advisories);
        // The daemon returns the nested InstantiateResult shape
        // ({instance:{instanceId}}); tolerate a flattened {instanceId}
        // too (walk-caught: reading only the flat field made `run`
        // print-and-exit-0 without ever following — the same
        // flattening confusion as the pre-existing instantiate
        // summary polish note from WF-1 rev1-r2).
        const instanceId =
          asString(res.data?.instance?.instanceId) ?? asString(res.data?.instanceId);
        if (res.status >= 400 || !instanceId) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        if (!opts.json) console.log(`● instance ${instanceId} created${scopeNotApplied(res.data) ? " UNSCOPED (scope not applied, see advisory above)" : ""} — following`);
        const code = await followInstance(client, instanceId, { json: opts.json ?? false });
        if (code !== 0) process.exitCode = code;
      });
    });

  cmd
    .command("watch <instanceId>")
    .description("Attach to an in-flight instance and follow it live (read-only; exit mirrors the outcome)")
    .option("--json", "Stream events as JSON lines for agents")
    .addHelpText("after", `
Read-only: renders the instance's current state (snapshot), then
streams live events until a terminal state. Attaching to an already
fast-moving instance is safe — steps that closed before attach render
from the snapshot exactly once. Exit codes: 0 = completed, 3 = workflow failed or aborted,
1/2 = transport errors.

Examples:
  $ rig workflow watch WF01ABC
  $ rig workflow watch WF01ABC --json
`)
    .action(async (instanceId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const code = await followInstance(client, instanceId, { json: opts.json ?? false });
        if (code !== 0) process.exitCode = code;
      });
    });

  // OPR.0.4.6.WF3 FR-4 — the ONE WF-3 mutation. BR-1: `route` routes;
  // it NEVER advances a step (hop count untouched; project remains the
  // sole advance path). Exception-lane by usage, not by gate.
  cmd
    .command("route <instanceId>")
    .description("Re-route the current frontier step to a new owner (same step, honest handoff closure; never advances)")
    .requiredOption("--to <session>", "New owner session (canonical <member>@<rig>)")
    .option("--actor-session <session>", "Your session, only when it can't be derived from the caller (a managed seat's is): recorded as claimed")
    .option("--packet <qitem-id>", "Frontier packet to route (required when more than one is live)")
    .option("--reason <text>", "Why the step is being re-routed (recorded in the audit trail)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Use when a step's owner is unresponsive (dead seat, compaction) and the
work should continue from the SAME step under a new owner. The old
owner's stale close attempts are structurally rejected afterwards
(packet_not_on_frontier).

If the step's packet was already passed on with rig queue handoff to that
same seat, route adopts the one successor there onto the frontier, with or
without --packet, and writes no queue row; running it again writes nothing.

Examples:
  $ rig workflow route WF01ABC --to dev2-driver@my-rig --reason "owner seat dead"
`)
    .action(async (instanceId: string, opts: {
      to: string;
      actorSession?: string;
      packet?: string;
      reason?: string;
      json?: boolean;
    }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          stepId?: string | null;
          closedPacketId?: string;
          newPacketId?: string;
          fromSession?: string;
          toSession?: string;
          instanceStatus?: string;
          adoptedHandoff?: { successorState?: string };
        }>(`/api/workflow/${encodeURIComponent(instanceId)}/route`, {
          toSession: opts.to,
          packetId: opts.packet,
          actorSession: opts.actorSession,
          reason: opts.reason,
        });
        printResult(opts.json ?? false, res.data, res.status);
        const body = res.data ?? {};
        if (body.adoptedHandoff) {
          // The packet was already handed off by the queue; its successor took its place and nothing was closed or created.
          const state = body.adoptedHandoff.successorState ?? "?";
          printOutcomeSummary(opts.json ?? false, res.status, {
            what: `Adopted the queue handoff of step ${body.stepId ?? "?"} to ${body.toSession ?? opts.to}: packet ${body.closedPacketId ?? "?"} was already handed off, and its successor ${body.newPacketId ?? "?"} (${state}) now holds the step`,
            state: `instance ${instanceId} = ${body.instanceStatus ?? "active"}; same step; no queue row closed or created; no step advanced`,
            next: !["pending", "in-progress", "blocked"].includes(state)
              ? `The successor is already ${state}; its outcome is on rig queue show ${body.newPacketId ?? "<packet>"}, and the step's exit is the workflow owner's to project`
              : ownerAdvancesLine("The owner", instanceId, body.newPacketId),
          });
          return;
        }
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `Re-routed step ${body.stepId ?? "?"} from ${body.fromSession ?? "?"} to ${body.toSession ?? opts.to} (packet ${body.closedPacketId ?? "?"} → ${body.newPacketId ?? "?"})`,
          state: `instance ${instanceId} = ${body.instanceStatus ?? "active"}; same step, new owner; no step advanced`,
          next: ownerAdvancesLine("The new owner", instanceId, body.newPacketId),
        });
      });
    });

  // OPR.0.4.6.WF5 FR-4 — resume: redrive a FAILED instance from the
  // failed step (BR-1 verb honesty: resume re-drives, it never advances
  // a step itself and never re-runs completed steps; waiting instances
  // resume via the shipped project path, not this verb).
  cmd
    .command("resume <instanceId>")
    .description("Redrive a FAILED instance from its failed step (completed steps never re-run; one fresh max_hops window)")
    .option("--actor-session <session>", "Your session, only when it can't be derived from the caller (a managed seat's is): recorded as claimed")
    .option("--occurrence <failed-qitem-id>", "Failure occurrence to redrive (required when more than one is unresolved)")
    .option("--decision <text>", "Durable instruction for the step owner (lands in the redrive packet)")
    .option("--owner <session>", "Send the redrive to this seat instead of re-resolving the step's owner from its role")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Use after diagnosing an exception item: the instance returns to active,
REBOUND to the step that failed, with a fresh packet routed to that
step's re-resolved owner, or to --owner when you name one (recorded as
named). The trail is preserved and extended; the
resolved exception occurrence closes; a NEW failure of the same step
raises a NEW occurrence honestly.

Examples:
  $ rig workflow resume WF01ABC \\
      --decision "flaky fixture fixed in commit abc123 — retry"
`)
    .action(async (instanceId: string, opts: {
      actorSession?: string;
      occurrence?: string;
      decision?: string;
      owner?: string;
      json?: boolean;
    }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{
          stepId?: string;
          newPacketId?: string;
          ownerSession?: string;
          ownerSource?: "named" | "resolved";
          ownerNote?: string;
          currentOwnerSession?: string;
          resumeCount?: number;
          exceptionItemsClosed?: number;
          absorbedReplay?: boolean;
        }>(`/api/workflow/${encodeURIComponent(instanceId)}/resume`, {
          actorSession: opts.actorSession,
          occurrenceId: opts.occurrence,
          decision: opts.decision,
          ownerSession: opts.owner,
        });
        printResult(opts.json ?? false, res.data, res.status);
        const body = res.data ?? {};
        const owner = `${body.ownerSession ?? "?"}${body.ownerSource ? ` (${body.ownerSource})` : ""}`
          + (body.currentOwnerSession && body.currentOwnerSession !== body.ownerSession ? `, now owned by ${body.currentOwnerSession}` : "");
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `${body.absorbedReplay ? "Replay absorbed, nothing redriven: instance" : "Redrove instance"} ${instanceId} from step ${body.stepId ?? "?"} (redrive #${body.resumeCount ?? "?"}; packet ${body.newPacketId ?? "?"} → ${owner}; ${body.exceptionItemsClosed ?? 0} exception item(s) resolved)${body.ownerNote ? `; ${body.ownerNote}` : ""}`,
          // An absorbed replay changed nothing, and the redrive it points at may already be closed.
          state: body.absorbedReplay
            ? `unchanged by this replay; this failure occurrence was already resumed (packet ${body.newPacketId ?? "?"})`
            : `instance ${instanceId} = active, rebound to ${body.stepId ?? "?"}; completed steps untouched; fresh max_hops window`,
          next: body.absorbedReplay
            ? `Check where the instance stands: rig workflow show ${instanceId}`
            : ownerAdvancesLine("The owner", instanceId, body.newPacketId),
        });
      });
    });

  cmd
    .command("abort <instanceId>")
    .description("Transactionally cancel every live packet and abort the whole workflow instance")
    .requiredOption("--reason <text>", "Why the whole instance is being aborted")
    .option("--actor-session <session>", "Your session, only when it can't be derived from the caller (a managed seat's is): recorded as claimed")
    .option("--json", "JSON output for agents")
    .action(async (instanceId: string, opts: { reason: string; actorSession?: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{ closedPacketIds?: string[]; alreadyClosedPacketIds?: string[]; advisories?: string[]; status?: string }>(
          `/api/workflow/${encodeURIComponent(instanceId)}/abort`,
          { reason: opts.reason, actorSession: opts.actorSession },
        );
        printResult(opts.json ?? false, res.data, res.status);
        printWorkflowAdvisories(res.data?.advisories);
        const alreadyClosed = res.data?.alreadyClosedPacketIds?.length ?? 0;
        printOutcomeSummary(opts.json ?? false, res.status, {
          what: `Aborted workflow ${instanceId}`,
          state: `${res.data?.status ?? "unknown"}; closed ${res.data?.closedPacketIds?.length ?? 0} live packet(s)`
            + (alreadyClosed > 0 ? `; ${alreadyClosed} already closed by the queue (see the advisory)` : ""),
          next: `Inspect: rig workflow trace ${instanceId}`,
        });
      });
    });

  // OPR.0.4.6.WF3 FR-3 part B — the needs-attention rollup. CLI-SIDE
  // composition per the arch ruling (Rev-4 rails): consumes the
  // API-carried instance.deadline classification + instance.status
  // from the SHIPPED read surface; counting/grouping/rendering only —
  // NO threshold or class is ever computed here, NO daemon route was
  // added (the WF-4-era web UI adds a daemon rollup endpoint under its
  // own authorization when it needs one; this verb is not the
  // permanent home of that composition).
  cmd
    .command("status")
    .description("Which instances need attention: counts + one row per failed/stuck/waiting instance with reason + next action (read-only)")
    .option("--json", "Rollup as JSON for agents")
    .addHelpText("after", `
Answers "what needs me" (list answers "what exists"). Every
attention-worthy instance appears exactly once with ALL its classes
(failed / stuck / waiting) and the actionable next step. A clean fleet
renders the proven-empty statement with counts — never a blank.

Examples:
  $ rig workflow status
  $ rig workflow status --json | jq '.attention[] | {instanceId, classes}'
`)
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        // #5295: finished instances only as counts, so the daemon doesn't inspect every one it ever ran. A daemon from
        // before this ignores the parameter and returns every row, which the rollup counts itself.
        const res = await client.get<unknown>("/api/workflow/list?finished=counts");
        if (res.status >= 400) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const body = res.data as { instances?: unknown[]; counts?: AttentionRollup["counts"] } | unknown[];
        const rows = (Array.isArray(body) ? body : body?.instances ?? []) as Parameters<typeof composeAttentionRollup>[0];
        const rollup = composeAttentionRollup(rows, Array.isArray(body) ? undefined : body?.counts);
        if (opts.json) {
          console.log(JSON.stringify(rollup));
          return;
        }
        for (const line of renderStatus(rollup)) console.log(line);
      });
    });

  return cmd;
}
