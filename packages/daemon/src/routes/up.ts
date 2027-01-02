import { withFreshStartupSelection } from "../domain/restore-plan-preview.js";
import { readRestorePoolState } from "../domain/seat-pool-slots.js";
import nodePath from "node:path";
import { readSeatEnvOverride } from "../domain/seat-env.js";
import { Hono } from "hono";
import { bootstrapFailureResponse } from "./bootstrap-failure-response.js";
import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "../domain/bootstrap-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { UpCommandRouter } from "../domain/up-command-router.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import { chooseRestoreSnapshot, joinAutomaticRestore, JOINED_AUTOMATIC_RESTORE_WARNING, runExistingRigRestore, type ExistingRigRestoreOutcome } from "../domain/existing-rig-restore.js";
import { normalizeCwdOverride } from "../domain/cwd-resolution.js";
import { buildRestorePlanPreview, collectPreviewSessionRows, type RestorePermissionSeat } from "../domain/restore-plan-preview.js";
import { piRestoreForecast } from "../domain/pi-conversation-record.js";
import { seatsStoppedBeforeStart } from "../domain/seat-stop-before-start.js";
import { planRestorePermission } from "../domain/permission-account.js";
import { readFreshOccupantRelations } from "../domain/fresh-occupant-relation.js";
import { loadTopologyManifest } from "../domain/topology/topology-manifest.js";
import { MultiRigLauncher } from "../domain/topology/multi-rig-launcher.js";
import { remoteUpLeaf } from "../domain/topology/remote-up-leaf.js";
import { loadHostRegistry } from "../domain/hosts/hosts-registry-reader.js";
import type { HttpHostEntry } from "../domain/hosts/hosts-registry-reader.js";
import { tmuxAttachCommand } from "../adapters/tmux-server.js";
import { bundleInstallChecks, writeInstallAudit } from "./bundles.js";
import { routingFailureWarnings } from "../domain/bundle-content-routing.js";
import type { SpecLibraryEntry, SpecLibraryService } from "../domain/spec-library-service.js";
import { teamLifecyclePolicyResponse } from "./team-lifecycle-policy.js";

/** The library rig spec a bare name names, as `rig up <name>` resolves it: one entry of that name (a user's spec ahead of a
 *  built-in of the same name), and `first-project`, the built-in starter's alias. None when the name is ambiguous. */
function libraryRigSpec(lib: SpecLibraryService | undefined, name: string): { entry: SpecLibraryEntry; canonical: string } | undefined {
  if (!lib) return undefined;
  const rigs = lib.list({ kind: "rig" });
  if (name === "first-project") {
    const starter = rigs.find((e) => e.name === "starter" && e.sourceType === "builtin");
    return starter ? { entry: starter, canonical: "starter" } : undefined;
  }
  const named = rigs.filter((e) => e.name === name);
  const user = named.filter((e) => e.sourceType !== "builtin");
  const pick = user.length === 1 ? user[0] : named.length === 1 ? named[0] : undefined;
  return pick ? { entry: pick, canonical: name } : undefined;
}

export const upRoutes = new Hono();

/**
 * OPR.0.3.2.CT — assemble the 3-part error response body
 * (fact / consequence / action) when a bootstrap result carries an
 * import_rig stage with status='blocked' and detail.code ===
 * 'attention_required'. Returns null when the result is not in that
 * shape (caller falls through to the normal partial-success path).
 *
 * Exported for narrow unit tests so the HG-4 shape is pinned without
 * needing the full daemon harness. Pure on the result shape.
 */
export function buildAttentionResponse(result: {
  rigId?: string;
  stages: Array<{ stage: string; status: string; detail?: unknown }>;
}): {
  error: { fact: string; consequence: string; action: string };
  attentionNodes: import("../domain/types.js").AttentionNode[];
} | null {
  const attentionStage = result.stages.find(
    (s) => s.stage === "import_rig"
      && s.status === "blocked"
      && (s.detail as { code?: string } | undefined)?.code === "attention_required",
  );
  if (!attentionStage) return null;
  const detail = attentionStage.detail as {
    code: string;
    message: string;
    attentionNodes: import("../domain/types.js").AttentionNode[];
  };
  const nodeCount = detail.attentionNodes.length;
  const sessionAttachHints = detail.attentionNodes
    .filter((n) => n.sessionName)
    .map((n) => tmuxAttachCommand(n.sessionName))
  const visibleAttachHints = sessionAttachHints.slice(0, 3).join(" ; ");
  const remainingAttachHintCount = Math.max(0, sessionAttachHints.length - 3);
  const attachHintText = visibleAttachHints
    ? `${visibleAttachHints}${remainingAttachHintCount > 0 ? ` ; plus ${remainingAttachHintCount} more listed in attentionNodes` : ""}`
    : "see `rig ps`";
  const rigIdDisplay = result.rigId ?? "(rigId unavailable)";
  return {
    error: {
      fact: detail.message,
      consequence: `Rig ${rigIdDisplay} is created and listable via \`rig ps\`. Members marked attention_required have not been proven interactive; a runtime may be waiting for input or may have exited.`,
      action: nodeCount === 1
        ? `Inspect the affected session and its reported reason before choosing recovery: ${attachHintText}.`
        : `Inspect each affected session listed in attentionNodes and its reported reason before choosing recovery: ${attachHintText}.`,
    },
    attentionNodes: detail.attentionNodes,
  };
}

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    bootstrapOrchestrator: c.get("bootstrapOrchestrator" as never) as BootstrapOrchestrator,
    bootstrapRepo: c.get("bootstrapRepo" as never) as BootstrapRepository,
    eventBus: c.get("eventBus" as never) as EventBus,
    podInstantiator: c.get("podInstantiator" as never) as import("../domain/rigspec-instantiator.js").PodRigInstantiator | undefined,
    upRouter: c.get("upRouter" as never) as UpCommandRouter,
    rigRepo: c.get("rigRepo" as never) as RigRepository,
    snapshotRepo: c.get("snapshotRepo" as never) as SnapshotRepository,
    snapshotCapture: c.get("snapshotCapture" as never) as SnapshotCapture,
    restoreOrchestrator: c.get("restoreOrchestrator" as never) as RestoreOrchestrator | undefined,
    runtimeAdapters: c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined,
  };
}

/**
 * Restore a rig by ID from its latest restore-usable snapshot.
 *
 * L3b: prefers `auto-pre-down` when present (existing behavior preserved as a
 * preference signal) but falls back to the latest manual snapshot whose
 * structural metadata satisfies `RestoreOrchestrator.restore`'s pre-validation.
 * The response payload echoes `snapshotKind` so the operator/CLI can surface
 * which snapshot was used.
 *
 * Used by /api/up (rig_name). The Explorer's /api/rigs/:rigId/up keeps its own request and response
 * contract and shares joinAutomaticRestore.
 */
async function restoreByRigId(rigId: string, rigName: string | null, deps: ReturnType<typeof getDeps>, c: { json: (data: unknown, status?: number) => Response }, freshLogicalIds?: string[], plan?: boolean, nonInterruptive?: boolean, requestedCwd?: string) {
  const { snapshotRepo } = deps;
  // Read once, as a fresh launch reads it: a remote `rig up --host` sends --cwd as typed, and a blank value is no override.
  const cwdOverride = normalizeCwdOverride(requestedCwd);
  // Daemon start restores a kernel a reboot left down. A request for that same restore, made while it
  // runs or just after, gets its outcome instead of a second launch or a refusal; see
  // joinAutomaticRestore for when the seats still count as that restore's. A request for something
  // else (--fresh seats, a different non-interruptive choice, a plan) takes the ordinary path.
  const sameLaunchChoice = () => nonInterruptive === undefined || nonInterruptive === deps.rigRepo.getRigNonInterruptive(rigId);
  // A different launch directory (`--cwd`) is a different launch: it takes the ordinary path, not the automatic one.
  if (!plan && !freshLogicalIds?.length && !cwdOverride && sameLaunchChoice()) {
    const joined = await joinAutomaticRestore(deps, rigId);
    if (joined && sameLaunchChoice()) return renderExistingRestore(rigId, rigName, deps, c, joined, true);
  }
  const choice = chooseRestoreSnapshot(deps, rigId);
  if (!choice.ok) return c.json(choice.body, choice.status);
  const { rig } = choice;

  // OPR.0.3.4.4 — read-only plan gate, BEFORE any restore mutation. The
  // rig_name path previously early-returned past the bootstrap plan gate, so
  // `rig up --existing <rig> --plan` mutated (the outage-01 bypass). Plan
  // mode never reaches restoreOrchestrator.restore(), and the auto-rehydrate
  // snapshot capture (itself a mutation) is reported as would-happen, never
  // performed.
  if (plan) {
    // Each seat's permission as this restore will start it: restore's own posture rule through the launch's resolver.
    const restorer = deps.restoreOrchestrator;
    const permissionOf = restorer ? (seat: RestorePermissionSeat) =>
      planRestorePermission(snapshotRepo.db, { ...seat, restorePosture: () => restorer.resolveRestorePosture(seat.nodeId, rig.rig.id) }) : undefined;
    // #5224: a tokenless Pi occupant whose own launch named a session file Pi has written, which restore resumes.
    const writtenConversation = piRestoreForecast(snapshotRepo.db, deps.runtimeAdapters);
    const preview = buildRestorePlanPreview(rig, choice.snapshot ?? null, collectPreviewSessionRows(snapshotRepo.db, rig, choice.snapshot ?? null, true), freshLogicalIds, Date.now(), readFreshOccupantRelations(snapshotRepo.db, rig.rig.id), undefined, permissionOf, readRestorePoolState(snapshotRepo.db, rig.nodes), seatsStoppedBeforeStart(snapshotRepo.db, rig.nodes.map((node) => node.id)), writtenConversation);
    const resolver = deps.podInstantiator;
    return c.json(freshLogicalIds?.length && resolver ? await withFreshStartupSelection(preview, rig, choice.snapshot ?? null, resolver.seatStartupSelection, snapshotRepo.db, freshLogicalIds) : preview, 200);
  }

  const fs = await import("node:fs");
  const run = await runExistingRigRestore(deps, choice, {
    freshLogicalIds,
    nonInterruptive,
    ...(cwdOverride ? { cwdOverride } : {}),
    exists: (p: string) => fs.existsSync(p),
  });
  return renderExistingRestore(rigId, rigName, deps, c, { ok: true, staleSnapshot: choice.staleSnapshot, ...run }, false);
}

async function renderExistingRestore(
  rigId: string, rigName: string | null, deps: ReturnType<typeof getDeps>,
  c: { json: (data: unknown, status?: number) => Response }, outcome: ExistingRigRestoreOutcome, joined: boolean,
) {
  if (!outcome.ok) return c.json(outcome.choice.body, outcome.choice.status);
  const { snapshot, capturedCurrentState, result, staleSnapshot } = outcome;
  const joinedWarning = joined ? [JOINED_AUTOMATIC_RESTORE_WARNING] : [];
  if (!result.ok && result.code === "restore_unavailable") {
    return c.json({ error: result.message }, 500);
  }
  if (!result.ok) {
    if (result.code === "pre_restore_validation_failed" || result.code === "service_boot_failed") {
      const validationFailed = result.code === "pre_restore_validation_failed";
      return c.json({
        status: result.result.rigResult,
        rigId,
        rigName,
        error: result.message,
        code: result.code,
        snapshotKind: snapshot.kind,
        ...result.result,
        ...(joined ? { warnings: [...result.result.warnings, ...joinedWarning] } : {}),
        ...(validationFailed ? { remediation: result.result.blockers?.map((blocker) => blocker.remediation) ?? [] } : {}),
      }, validationFailed ? 409 : 400);
    }
    return c.json({ error: result.message, code: result.code, ...(joined ? { warnings: joinedWarning } : {}) }, result.code === "rig_not_stopped" ? 409 : 400);
  }

  // Compute attach command from first running node (same logic as /api/rigs/:id/up)
  const { getNodeInventory } = await import("../domain/node-inventory.js");
  const inventory = getNodeInventory(deps.snapshotRepo.db, rigId);
  const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
  const attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;

  return c.json({
    status: "restored",
    rigId,
    rigName,
    snapshotId: snapshot.id,
    snapshotKind: snapshot.kind,
    rigResult: result.result.rigResult,
    nodes: result.result.nodes,
    // Seats this restore didn't start, with why; rig up names the ones still in the rig.
    excludedNodes: result.result.excludedNodes,
    // Seats this restore left stopped on purpose (a drained seat pool agent), outside `nodes` and the rig result.
    keptDown: result.result.keptDown,
    // Seats whose session was confirmed live, left as they are, outside `nodes` and the rig result.
    leftInPlace: result.result.leftInPlace,
    // Seats it left down without starting (they changed under their lease), each with why, outside `nodes`.
    notStarted: result.result.notStarted,
    warnings: [...joinedWarning, ...(capturedCurrentState
      ? [staleSnapshot
          ? "The selected restore snapshot did not match current occupant state; captured current DB state as auto-rehydrate snapshot for reboot recovery."
          : "No restore-usable snapshot existed; captured current DB state as auto-rehydrate snapshot for reboot recovery.", ...result.result.warnings]
      : result.result.warnings)],
    attachCommand,
  }, 200);
}

// POST /api/up — the hero route
upRoutes.post("/", async (c) => {
  const { bootstrapOrchestrator, bootstrapRepo, eventBus, upRouter } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const plan = body["plan"] === true;
  const autoApprove = body["autoApprove"] === true;
  const nonInterruptive = typeof body["nonInterruptive"] === "boolean" ? body["nonInterruptive"] : undefined;
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : undefined;

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // `rig up --env KEY=VALUE`: environment for this launch only. It is not saved with the rig.
  const envOverride = readSeatEnvOverride(body["envOverride"]);
  // `rig up <spec> --name <rig>`: the rig's name instead of the spec's `name:`. The launch lock below stays
  // per source, so two simultaneous launches of one spec answer 409 even under different names.
  const rigName = typeof body["rigName"] === "string" && body["rigName"] !== "" ? body["rigName"] : undefined;

  // Route source — classify raw sourceRef first, only resolve path for file-based kinds
  let sourceKind: string;
  let resolvedSourceRef = sourceRef;
  try {
    const route = upRouter.route(sourceRef);
    sourceKind = route.sourceKind;

    // A bare name with no active rig of that name that names a library rig spec launches that spec fresh, as `rig up <name>`
    // does: someone naming a library spec expects the library, so an archived rig of that name is named in the
    // answer, with the way to bring it back, and is not restored. With rigName the launch is under the new name.
    let libraryNotes: string[] = [];
    if (sourceKind === "rig_name") {
      const { rigRepo } = getDeps(c);
      // `existing: true` (rig up --existing) means the name is a rig's, never a library spec's.
      const library = body["existing"] === true ? undefined
        : libraryRigSpec(c.get("specLibraryService" as never) as SpecLibraryService | undefined, sourceRef);
      const names = library ? [...new Set([sourceRef, library.canonical])] : [];
      if (library && names.every((n) => rigRepo.findUnarchivedRigsByName(n).length === 0)) {
        const archived = rigName !== undefined ? [] : names.flatMap((n) => rigRepo.findRigsByName(n).map((r) => ({ name: n, id: r.id })));
        libraryNotes = archived.map(({ name, id }) =>
          `Note: an archived rig named "${name}" exists (${id}); this launches the library's ${library.entry.name} fresh. To bring the archived one back instead: rig unarchive ${id}, then rig up ${name}.`);
        // A built-in spec's seats work in the caller's directory, which rig up supplies; a client with none names one.
        if (library.entry.sourceType === "builtin" && !cwdOverride) {
          return c.json({
            error: `"${sourceRef}" is the library's ${library.entry.name} spec, so it launches fresh. A built-in spec needs a working directory for its seats: pass cwd (MCP rig_up) or cwdOverride (the API), as rig up passes the directory it runs in.`,
            code: "library_cwd_required", librarySpec: { name: library.entry.name, sourcePath: library.entry.sourcePath },
            ...(libraryNotes.length > 0 ? { warnings: libraryNotes } : {}),
          }, 400);
        }
        sourceKind = "rig_spec";
        resolvedSourceRef = library.entry.sourcePath;
        // Every answer from here on carries the notes, as the rig-name branch's answer wrapper does for its own note.
        if (libraryNotes.length > 0) {
          const json = c.json.bind(c);
          (c as { json: typeof c.json }).json = ((data: unknown, status?: number) => json(data && typeof data === "object" && !Array.isArray(data)
            ? { ...(data as Record<string, unknown>), warnings: [...(((data as Record<string, unknown>)["warnings"] as string[] | undefined) ?? []), ...libraryNotes] }
            : data, status as never)) as typeof c.json;
        }
      }
    }

    // Rig name: restore from latest auto-pre-down snapshot
    if (sourceKind === "rig_name") {
      const { rigRepo } = getDeps(c);
      const activeRigs = rigRepo.findUnarchivedRigsByName(sourceRef);
      const rigs = activeRigs.length > 0 ? activeRigs : rigRepo.findRigsByName(sourceRef);
      if (rigs.length === 0) {
        return c.json({ error: `No rig found named "${sourceRef}". Provide a .yaml spec path to create a new rig.`, code: "rig_not_found" }, 404);
      }
      if (rigs.length > 1) {
        const ids = rigs.map((r) => r.id).join(", ");
        return c.json({ error: `Multiple rigs named "${sourceRef}" found (IDs: ${ids}). Use rig restore --rig <rigId> with a specific rig ID.`, code: "ambiguous_name" }, 409);
      }
      const freshLogicalIds = Array.isArray(body["freshLogicalIds"])
        ? (body["freshLogicalIds"] as unknown[]).filter((v): v is string => typeof v === "string")
        : undefined;
      // #513: with no active rig of that name, a sole archived one is restored. It is unarchived as it is restored, so the
      // rig that is running again shows in rig ps, and the answer says so (a plan says it would). Every door gets this here.
      const sole = rigs[0]!;
      const policy = !plan && teamLifecyclePolicyResponse(c, "start", sole.id);
      if (policy) return policy;
      let answer: { json: (data: unknown, status?: number) => Response } = c;
      if (activeRigs.length === 0) {
        const note = plan
          ? `Rig "${sourceRef}" is archived; restoring it by name would also unarchive it, so it shows in rig ps again.`
          : `Rig "${sourceRef}" was archived; restoring it by name unarchived it, so it shows in rig ps again. To hide it again: rig archive ${sole.id}.`;
        if (!plan) {
          const eventBus = c.get("eventBus" as never) as EventBus;
          const done = eventBus.db.transaction(() => {
            const changed = rigRepo.unarchiveRig(sole.id);
            return changed ? eventBus.persistWithinTransaction({ type: "rig.unarchived", rigId: sole.id }) : null;
          })();
          if (done) eventBus.notifySubscribers(done);
        }
        answer = { json: (data, status) => c.json(data && typeof data === "object" && !Array.isArray(data)
          ? { ...(data as Record<string, unknown>), unarchived: { rigId: sole.id, applied: !plan },
              warnings: [...(((data as Record<string, unknown>)["warnings"] as string[] | undefined) ?? []), note] }
          : data, status as never) };
      }
      // `rig up <rig> --existing --cwd <dir>`: the launch directory for every restored seat, this run only.
      return restoreByRigId(sole.id, sourceRef, getDeps(c), answer, freshLogicalIds, plan, nonInterruptive, cwdOverride) as any;
    }

    // File-based: resolve path now (a library spec named above already has its path)
    if (resolvedSourceRef === sourceRef) resolvedSourceRef = nodePath.resolve(sourceRef);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }

  // All remaining sources create a fresh generation. A matching name is not an existing rig ID.
  const policy = !plan && teamLifecyclePolicyResponse(c, "start", null);
  if (policy) return policy;

  // ── OPR.0.4.4.11 — topology branch (FR-2..FR-5) ──────────────────────────
  if (sourceKind === "topology") {
    // R11-2 daemon side (arch ruling 4 — enforcement on the public write
    // path so every client inherits): a placement flag combined with a
    // topology source is rejected; per-entry `host:` is the ONLY topology
    // placement mechanism.
    if (typeof body["host"] === "string" && (body["host"] as string).trim() !== "") {
      return c.json(
        {
          error:
            "a topology source cannot take a host placement flag: per-entry 'host:' in the manifest is the ONLY placement mechanism for topologies (two placement mechanisms must not coexist). Put 'host: <id>' on the entries to place remotely.",
          code: "host_flag_topology",
        },
        400,
      );
    }
    if (plan) {
      return c.json({ error: "plan mode is not supported for topology sources in v0 — validate the manifest with a dry read or run the up directly", code: "topology_plan_unsupported" }, 400);
    }

    const manifestRes = loadTopologyManifest(resolvedSourceRef);
    if (!manifestRes.ok) {
      return c.json({ error: manifestRes.errors.join("\n"), errors: manifestRes.errors, code: "invalid_topology_manifest" }, 400);
    }

    // Path-form entry sources resolve against the MANIFEST's directory — the
    // manifest is the portable artifact (FR-1: same file, second
    // environment, same topology). Bare names pass through untouched.
    const manifestDir = nodePath.dirname(resolvedSourceRef);
    const resolveEntrySource = (source: string): string =>
      /[\\/]/.test(source) || /\.(ya?ml|rigbundle|rigtopology)$/i.test(source)
        ? nodePath.resolve(manifestDir, source)
        : source;

    const launcher = new MultiRigLauncher({
      // The SAME public lock pair this route uses for single-rig ups
      // (guard G-2): the launcher participates in the route-side lock set.
      // resolveLocalRef makes the lock key IDENTICAL to the launch ref
      // (guard F1) — launchLocal receives the already-resolved ref.
      resolveLocalRef: resolveEntrySource,
      tryAcquire: (ref) => bootstrapOrchestrator.tryAcquire(ref),
      release: (ref) => bootstrapOrchestrator.release(ref),
      launchLocal: async (entryRef) => {
        let entryKind: string;
        try {
          entryKind = upRouter.route(entryRef).sourceKind;
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
        // Defense-in-depth only: the parse-time v0 source-form boundary in
        // the manifest validator (spec paths ONLY) rejects these before the
        // walk starts; these guards keep the leaf honest if a future caller
        // bypasses validation.
        if (entryKind === "topology") {
          return { ok: false, error: `entry '${entryRef}' is itself a topology — nested topologies are not supported; entries must be single-rig spec paths` };
        }
        if (entryKind === "rig_name") {
          return {
            ok: false,
            error: `entry '${entryRef}' resolves as an existing-rig name; v0 topology entries are spec paths only — restore existing rigs directly with 'rig up ${entryRef}'`,
          };
        }
        // The EXISTING single-rig leaf: the same public bootstrap() entry
        // this route calls — stages/locks/provenance untouched (FR-3).
        const result = await bootstrapOrchestrator.bootstrap({
          mode: "apply",
          sourceRef: entryRef,
          sourceKind: entryKind as "rig_spec" | "rig_bundle",
          autoApprove,
          nonInterruptive,
        });
        if (result.status === "completed") {
          eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef: entryRef });
          return { ok: true };
        }
        eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef: entryRef, error: result.errors[0] ?? result.status });
        return { ok: false, error: result.errors[0] ?? `bootstrap ${result.status}` };
      },
      // The SHIPPED remote single-rig leaf (POST {host}/api/up). Path-form
      // refs resolve on the REMOTE daemon's filesystem — the shipped
      // remote-up semantics, unchanged.
      launchRemote: (source, host) => remoteUpLeaf({ sourceRef: source, autoApprove, nonInterruptive }, host as HttpHostEntry),
      loadRegistry: () => loadHostRegistry(),
    });

    const aggregate = await launcher.launch(manifestRes.manifest);
    // Honest aggregate either way: 200 only when EVERY entry is ok (FR-5).
    return c.json({ topology: sourceRef, ...aggregate }, aggregate.ok ? 200 : 500);
  }

  // Bundle apply requires targetRoot
  if (sourceKind === "rig_bundle" && !plan && !targetRoot) {
    return c.json({ error: "targetRoot is required for bundle apply mode" }, 400);
  }

  // Concurrency lock
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: `Already in progress for this source: another rig up of ${sourceRef} is still running on this daemon, so this one started nothing. Wait for it to finish (rig ps shows its rig), then retry only if you still need to.`, code: "conflict" }, 409);
  }

  try {
    // A .rigbundle takes the install route's checks here too, so `rig up <file>`, `rig up --host` and MCP
    // rig_up check it as `rig bundle install` does: manifest safety, compatibility and a running rig of that name.
    const cliVersion = typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined;
    let bundleMeta: { bundleManifest: Record<string, unknown>; rigName: string | undefined; warnings?: string[] } | undefined;
    if (sourceKind === "rig_bundle") {
      const checked = await bundleInstallChecks(resolvedSourceRef, {
        skipVersionCheck: body["skipVersionCheck"] === true, onVersionShortfall: "warn", force: body["force"] === true, cliVersion, rigRepo: getDeps(c).rigRepo, rigName,
      });
      if (!checked.ok) return c.json(checked.body, checked.status);
      bundleMeta = checked.installMeta;
    }
    const audit = (outcome: "success" | "failed" | "partial", rigId?: string, routingFailures?: Array<{ kind: string; error: string }>) => {
      if (bundleMeta) writeInstallAudit({ bundlePath: resolvedSourceRef, outcome, targetRigId: rigId, targetRigName: rigName ?? bundleMeta.rigName,
        cliVersion, bundleManifest: bundleMeta.bundleManifest, routingFailures });
    };
    const withBundleWarnings = (warnings: string[] | undefined) => [...(bundleMeta?.warnings ?? []).filter((w) => !warnings?.includes(w)), ...(warnings ?? [])];

    if (plan) {
      // Plan mode — no run lifecycle
      const result = await bootstrapOrchestrator.bootstrap({
        mode: "plan",
        sourceRef: resolvedSourceRef,
        sourceKind,
        cwdOverride,
        targetRoot,
        rigName,
      });

      if (result.status === "planned") {
        eventBus.emit({ type: "bootstrap.planned", runId: result.runId, sourceRef, stages: result.stages.length });
        return c.json(bundleMeta?.warnings ? { ...result, warnings: withBundleWarnings(result.warnings) } : result, 200);
      }
      // Plan failed
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: result.errors[0] ?? "plan failed" });
      const failure = bootstrapFailureResponse(result, "plan");
      // A spec that fails still says the bundle's version fell short of its minimum, or wasn't checked.
      return c.json(bundleMeta?.warnings ? { ...failure.body, warnings: withBundleWarnings(failure.body.warnings) } : failure.body, failure.status);
    }

    // Apply mode — full lifecycle
    const run = bootstrapRepo.createRun(sourceKind, resolvedSourceRef);
    // Set once the launch's own outcome is recorded, so a later failure while answering never records a second, failed one.
    let launchAudited = false;
    bootstrapRepo.updateRunStatus(run.id, "running");
    eventBus.emit({ type: "bootstrap.started", runId: run.id, sourceRef });

    try {
      const result = await bootstrapOrchestrator.bootstrap({
        mode: "apply",
        sourceRef: resolvedSourceRef,
        sourceKind,
        autoApprove,
        nonInterruptive,
        cwdOverride,
        envOverride,
        rigName,
        targetRoot,
        runId: run.id,
      });

      // A pod-aware (v2) bundle routed its contents before launch; a legacy v1 bundle routes them once it has
      // installed, as POST /api/bundles/install does. Routing never fails the launch.
      if (bundleMeta && (result.status === "completed" || result.status === "partial")) {
        const routing = result.bundleRouting
          ?? (result.status === "completed" ? await bootstrapOrchestrator.routeBundleContents(resolvedSourceRef, rigName) : undefined);
        const warnings = withBundleWarnings(result.warnings);
        if (!result.bundleRouting) warnings.push(...(routing?.warnings ?? []).filter((w) => !warnings.includes(w)), ...routingFailureWarnings(routing));
        // The routing at the top level as the install route answers it, so a client prints one routing summary for both.
        Object.assign(result, routing ?? {}, { warnings });
        audit(result.status === "completed" ? "success" : "partial", result.rigId, routing?.routingFailures);
        launchAudited = true;
      } else if (bundleMeta) {
        audit("failed", undefined, result.bundleRouting?.routingFailures);
        launchAudited = true;
      }

      if (result.status === "completed") {
        eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef });

        // Compute attach command from first running node
        let attachCommand: string | null = null;
        if (result.rigId) {
          const { getNodeInventory } = await import("../domain/node-inventory.js");
          const inventory = getNodeInventory(bootstrapRepo.db, result.rigId);
          const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
          attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;
        }

        return c.json({ ...result, attachCommand }, 201);
      }
      if (result.status === "partial") {
        const ok = result.stages.filter((s) => s.status === "ok").length;
        const fail = result.stages.filter((s) => s.status === "failed" || s.status === "blocked").length;
        eventBus.emit({ type: "bootstrap.partial", runId: result.runId, sourceRef, rigId: result.rigId, completed: ok, failed: fail });

        // Compute attach command from first running node
        let attachCommand: string | null = null;
        if (result.rigId) {
          const { getNodeInventory } = await import("../domain/node-inventory.js");
          const inventory = getNodeInventory(bootstrapRepo.db, result.rigId);
          const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
          attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;
        }

        // OPR.0.3.2.CT — when the partial outcome carries an
        // attention_required import_rig stage (either the all-attention
        // path from the instantiator's new outcome variant OR the
        // mixed launched+attention path the orchestrator routes the
        // same way), surface a 3-part error so the operator sees the
        // affected sessions and inspect their actual state. The rig + sessions are
        // PRESERVED on disk; `rig ps` lists them. PRD HG-4.
        const attentionResponse = buildAttentionResponse(result);
        if (attentionResponse) {
          return c.json({ ...result, attachCommand, ...attentionResponse }, 409);
        }

        return c.json({ ...result, attachCommand }, 200);
      }
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: result.errors[0] ?? "failed" });
      const failure = bootstrapFailureResponse(result, "apply");
      return c.json(bundleMeta?.warnings ? { ...failure.body, warnings: withBundleWarnings(failure.body.warnings) } : failure.body, failure.status);
    } catch (err) {
      bootstrapRepo.updateRunStatus(run.id, "failed");
      eventBus.emit({ type: "bootstrap.failed", runId: run.id, sourceRef, error: (err as Error).message });
      if (!launchAudited) audit("failed");
      return c.json({ runId: run.id, status: "failed", error: (err as Error).message }, 500);
    }
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});
