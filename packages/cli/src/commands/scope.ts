// release-0.3.2 slice 12 — `rig scope` CLI primitive.
//
// Command grammar: rig scope <tier> <verb>. v0 ships `mission` +
// `slice` tiers; `project` and `sub-slice` are reserved per the
// substrate convention `conventions/scope-and-versioning/README.md`
// (stage: provisional). The CLI mints stable dot-IDs into created
// mission/slice frontmatter per §1 of that convention.

import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import YAML from "yaml";
import { readParentScope, validateMissionParent } from "@openrig/daemon/mission-parent";
import { DaemonClient } from "../client.js";
import { attestationLineage, type AttestationLineage } from "../lib/scope/attestation-lineage.js";
import { getDaemonStatus, getDaemonUrl , statusGuardMessage } from "../daemon-lifecycle.js";
import { renderDaemonTransportError } from "../cli-error.js";
import { daemonMayAnswer } from "../daemon-reachability.js";
import { realDeps } from "./daemon.js";

import {
  CLOSE_REASONS,
  MISSION_TEMPLATE_KINDS,
  NON_DELIVERY_CLOSE_REASONS,
  SLICE_TEMPLATE_KINDS,
  STAGE_VALUES,
  ScopeCliError,
  type CloseReason,
  type MissionInfo,
  type MissionTemplateKind,
  type SliceInfo,
  type SliceTemplateKind,
  type SliceState,
  type Stage,
} from "../lib/scope/types.js";
import {
  DEFAULT_PROJECT_PREFIX,
  inferMissionDotId,
  isMissionDotId,
  isSliceDotId,
  nextEscapeBandOrdinal,
  sliceIdFromMission,
} from "../lib/scope/dot-id.js";
import {
  buildMissionDependencyGraph,
  ensureMissionId,
  ensureMissionIdPersisted,
  enclosingMissionsRoot,
  projectIdPrefix,
  findMission,
  missionNotFoundError,
  missionsNamedElsewhere,
  showMissionIn,
  uncheckedProjectsSentence,
  indexerReadsStatusIn,
  readIndexerSliceStatus,
  resolveNodeFile,
  findSlice,
  listMissions,
  listSlices,
  moveSlice,
  rollbackMovedSlice,
  nextSliceNN,
  tryClaimSliceNN,
  isSliceNNTaken,
  NOTES_FILE_PRECEDENCE,
  pad2,
  readFrontmatter,
  resolveNotesFile,
  readProjectMissionsRoot,
  resolveMissionsRoot,
  splitFrontmatter,
  todayDateISO,
  updateFrontmatter,
  editFrontmatter,
} from "../lib/scope/scope-fs.js";
import {
  renderCapabilityDeltaTemplate,
  renderNotesTemplate,
  renderMissionProgressTemplate,
  renderMissionTemplate,
  renderSliceProofTemplate,
  renderSliceProgressTemplate,
  renderSliceTemplate,
  titleFromSlug,
} from "../lib/scope/templates.js";
import {
  addProgressRow,
  DEFAULT_PROGRESS_SECTION,
  parseStatus,
  PROGRESS_STATUSES,
  setProgressRow,
  setCurrentState,
} from "../lib/scope/progress-edit.js";
import { deriveScopeTrust } from "../lib/scope/trust.js";
import { capabilityDeltaExpiryFindings } from "../lib/scope/capability-delta.js";
import {
  applyMissionCompositionEdits,
  appendMissionMembership,
  nextMissionMembershipOrder,
  planMissionMembershipAdd,
  planMissionMembershipRemove,
  planMissionMembershipSetActive,
  type MissionCompositionEdit,
} from "../lib/scope/mission-composition.js";
import { isPlaceholderOnlyBlock } from "../lib/scope/scaffold-placeholder.js";

// ---------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------

interface Stdout {
  write: (text: string) => void;
}

function makeStdout(): Stdout {
  return { write: (text: string) => process.stdout.write(text) };
}

/** The lifecycle compiler names a mission's workflow by `metadata.name`, so the scaffold records it (quoted: a name
 *  only excludes whitespace and path separators), and its dot-ID as `metadata.id`, the same id its SPEC.md carries. */
const missionManifest = (name: string, id: string) => `schema: openrig.mission/v0alpha1
kind: mission
# The project proof rollup counts only missions whose status is active or
# release-candidate. A new mission is planned, so it stays outside the rollup
# until you change this to active (or release-candidate).
metadata:
  name: ${JSON.stringify(name)}
  id: ${JSON.stringify(id)}
  status: planned
composition:
  mission_markdown:
    spec: SPEC.md
  slices: []
# Optional team and SDLC sections are added here.
`;

/** Proof readiness reads build-order edges only from `execution.depends_on` (sdlc-conventions EC-1); `--execution-depends-on`
 *  is the explicit way to write them. Without it no `execution` block is written, so the slice keeps no recorded edges
 *  and no execution contract. Edges never make a slice runnable: lifecycle eligibility also needs that contract. */
const sliceManifest = (executionDependsOn: string[] | undefined) => `schema: openrig.slice/v0alpha1
kind: slice
composition:
  mission: ../../mission.yaml
  slice_markdown:
    spec: SPEC.md
    progress: PROGRESS.md
    proof: PROOF.md
${executionDependsOn ? `execution:\n  depends_on: ${JSON.stringify(executionDependsOn)}\n` : ""}# Optional assignment, SDLC, and evidence sections are added here.
`;

function emit(out: Stdout, payload: unknown, json: boolean, lines?: string[]): void {
  if (json) {
    out.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }
  if (lines) {
    for (const line of lines) out.write(line + "\n");
    return;
  }
  out.write(JSON.stringify(payload, null, 2) + "\n");
}

function fail(err: unknown, json: boolean, out: Stdout): never {
  if (err instanceof ScopeCliError) {
    if (json) {
      out.write(JSON.stringify({
        ok: false,
        error: { fact: err.fact, consequence: err.consequence, action: err.action },
      }, null, 2) + "\n");
    } else {
      process.stderr.write(`Error: ${err.fact}\n${err.consequence}\n${err.action}\n`);
    }
  } else if (!renderDaemonTransportError(err, { out: (l) => out.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`), json })) {
    // A daemon timeout says the outcome is unknown and to check before any retry; anything else as before.
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
  }
  process.exit(1);
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Build-order edges name sibling slices by dot-ID under their mission, never the slice itself. One rule for
 *  `slice create` and `slice set`, so both write the same edges. */
function validateSliceDependencies(id: string, missionId: string, lists: Array<[flag: string, ids: string[]]>, consequence: string): void {
  for (const [flag, ids] of lists) for (const dependency of ids) {
    if (dependency === id) {
      throw new ScopeCliError({
        fact: `Slice ${id} cannot depend on itself.`,
        consequence,
        action: `Use a different sibling slice ID, or omit ${flag}.`,
      });
    }
    if (!isSliceDotId(dependency) || !dependency.startsWith(`${missionId}.`)) {
      throw new ScopeCliError({
        fact: `Dependency "${dependency}" is not a sibling slice dot-ID under ${missionId}.`,
        consequence,
        action: `Use a sibling ID shaped like ${missionId}.<n>, or omit ${flag}.`,
      });
    }
  }
}

function sliceManifestRef(missionPath: string, slicePath: string): string {
  return path.relative(missionPath, path.join(slicePath, "slice.yaml")).split(path.sep).join("/");
}

function rollbackComposition(edits: MissionCompositionEdit[]): void {
  applyMissionCompositionEdits(edits.map((edit) => ({
    manifestPath: edit.manifestPath,
    original: edit.updated,
    updated: edit.original,
  })));
}

interface RootOpts {
  workspace?: string;
}

function getOpts(cmd: Command): RootOpts {
  // commander v13 attaches opts on the parent.
  let walker: Command | null = cmd;
  while (walker) {
    const o = walker.opts() as RootOpts;
    if (o.workspace) return o;
    walker = walker.parent;
  }
  return {};
}

/** FR-5: a one-line human render of the derived stage. Shows the declared
 *  stage, and (when a weak `verified` downgrades it) the effective stage +
 *  why. Derived at read time; nothing is written. */
function formatTrustLine(trust: ReturnType<typeof deriveScopeTrust>): string {
  const declared = trust.declaredStage || "—";
  if (trust.downgraded) {
    return `  stage: ${declared} (effective: ${trust.effectiveStage} — ${trust.verified.status})\n`;
  }
  return `  stage: ${declared}\n`;
}

// ---------------------------------------------------------------------
// rig scope slice ls
// ---------------------------------------------------------------------

/** Queue-derived states (#2729), the same set `GET /api/slices` reports in `derivedState`. */
const QUEUE_DERIVED_STATES = ["blocked", "in-progress", "pending", "idle", "none", "unknown"] as const;
type QueueDerivedState = (typeof QUEUE_DERIVED_STATES)[number];

const QUEUE_DERIVED_HELP = "blocked (an open item is blocked) > in-progress > pending (open items, in that precedence) | idle (matched items, none open; not \"nobody is working on it\") | none (no matched items) | unknown (counts could not be read)";

function physicalSlicePath(slicePath: string): string | null {
  try {
    return fs.realpathSync.native(slicePath);
  } catch {
    return null;
  }
}

/** Why a listed slice shows `unknown`, when the daemon did answer for it. */
type QueueStateCause = "missing" | "unrecognized" | "unreadable-counts" | "unresolved-path";
type QueueStateEntry = { state: QueueDerivedState; cause: QueueStateCause | null };

/** Queue-derived state of each slice, read from the daemon's one `GET /api/slices` list. The join is by physical
 *  path, so it holds only when the daemon is this home's own daemon: an absolute path alone cannot tell two
 *  workspaces on different hosts apart. `isLocalInstance()` compares the daemon's `/healthz` instance id with this
 *  home's durable id, even on a loopback or forwarded endpoint. A slice the daemon does not list, a row without
 *  `derivedState` (an older daemon), or a daemon that cannot answer all yield `unknown`: a state that could not be
 *  read is never `idle` or `none`. A malformed list is discarded whole, never used in part. `listed` is true only
 *  when a well-formed list was read. Per-slice causes are kept so the caller can warn only about the slices it shows. */
async function readQueueDerivedStates(): Promise<{ states: Map<string, QueueStateEntry>; warnings: string[]; listed: boolean }> {
  const unreadable = (why: string) => ({ states: new Map<string, QueueStateEntry>(), warnings: [`${why} Queue state is unknown for every slice.`], listed: false });
  try {
    const status = await getDaemonStatus(realDeps());
    if (!daemonMayAnswer(status)) return unreadable(statusGuardMessage(status).fact);
    const client = new DaemonClient();
    if (!(await client.isLocalInstance())) {
      return unreadable("Could not confirm that the daemon is this home's own daemon (this home's identity is missing, or the daemon's instance id did not match or could not be read), so its slice paths cannot be matched to local slices.");
    }
    const res = await client.get<{ slices?: unknown }>("/api/slices?filter=all");
    if (res.status >= 400) return unreadable(`GET /api/slices answered ${res.status}.`);
    const listed = res.data?.slices;
    if (!Array.isArray(listed)) throw new Error("the slice list is missing or is not an array");
    // Validate every entry before using any, so a bad entry leaves no partial result behind. A path must be
    // absolute: a relative or empty one would be resolved against this shell's working directory and could
    // name a different workspace's slice.
    const states = new Map<string, QueueStateEntry>();
    for (const entry of listed as unknown[]) {
      const row = entry as { slicePath?: unknown; derivedState?: unknown } | null;
      if (row === null || typeof row !== "object" || typeof row.slicePath !== "string" || !path.isAbsolute(row.slicePath)) {
        throw new Error("a slice entry is malformed or has an empty or non-absolute path");
      }
      const derived = QUEUE_DERIVED_STATES.find((state) => state === row.derivedState);
      const cause: QueueStateCause | null = row.derivedState === undefined ? "missing"
        : !derived ? "unrecognized"
        : derived === "unknown" ? "unreadable-counts"
        : null;
      const physicalPath = physicalSlicePath(row.slicePath);
      // An entry whose path cannot resolve locally (for example, a cached row after a slice folder was moved or
      // removed) cannot match any local slice; skip it so unaffected slices keep their states and a local slice at
      // a moved path stays unknown under the existing "not in the daemon's list" warning.
      if (physicalPath === null) continue;
      states.set(physicalPath, { state: derived ?? "unknown", cause });
    }
    return { states, warnings: [], listed: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return unreadable(`Could not read queue state from the daemon: ${message}.`);
  }
}

function buildSliceLsCommand(): Command {
  const cmd = new Command("ls")
    .description("List slices in a mission (or across all missions)")
    .option("--mission <name>", "Restrict to a single mission")
    .option("--state <state>", "Filter: active (in flight, blocked included) | shipped (delivered in place: shipped or done) | closed (in closed/, or superseded, retired or closed in place) | all", "active")
    .option("--with-queue", `Add the queue-derived state beside the authored status, read from the daemon's queue rows. It needs this home's own daemon: one it cannot confirm as that (a daemon on another host, say) gives unknown. The authored status is unchanged. ${QUEUE_DERIVED_HELP}`)
    .option("--derived <state>", `Keep only slices with this queue-derived state (reads the daemon like --with-queue): ${QUEUE_DERIVED_STATES.join(" | ")}`)
    .option("--json", "Machine-readable output")
    .action(async (opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      const state = (opts.state as SliceState) ?? "active";
      if (!["active", "closed", "shipped", "all"].includes(state)) {
        fail(new ScopeCliError({
          fact: `Unknown --state value "${state}".`,
          consequence: "Command did not run.",
          action: "Pick one of: active, closed, shipped, all.",
        }), json, out);
      }
      const derivedFilter = typeof opts.derived === "string" ? opts.derived.toLowerCase() : null;
      if (derivedFilter !== null && !(QUEUE_DERIVED_STATES as readonly string[]).includes(derivedFilter)) {
        fail(new ScopeCliError({
          fact: `Unknown --derived value "${opts.derived}".`,
          consequence: "Command did not run.",
          action: `Pick one of: ${QUEUE_DERIVED_STATES.join(", ")}.`,
        }), json, out);
      }
      const withQueue = Boolean(opts.withQueue) || derivedFilter !== null;
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace,
          quietOtherProjects: typeof opts.mission === "string" && path.isAbsolute(opts.mission) });
        const missions = opts.mission
          ? [findMission(missionsRoot, opts.mission)]
          : listMissions(missionsRoot);
        const queue = withQueue ? await readQueueDerivedStates() : null;
        const rows: unknown[] = [];
        const lines: string[] = [];
        let considered = 0;
        let unlisted = 0;
        const causes: Record<QueueStateCause, number> = { missing: 0, unrecognized: 0, "unreadable-counts": 0, "unresolved-path": 0 };
        for (const mission of missions) {
          const slices = listSlices(mission, state);
          for (const slice of slices) {
            // Resolve the physical path only when queue state was asked for: the default listing stays filesystem-light.
            // Warnings count the slices of this listing (after mission and authored-state selection, before the
            // derived filter), so one a filter hides is still explained and another mission's slices are not counted.
            let derivedState: QueueDerivedState | null = null;
            if (queue) {
              const physicalPath = physicalSlicePath(slice.absPath);
              const entry = physicalPath === null ? undefined : queue.states.get(physicalPath);
              considered++;
              if (physicalPath === null) causes["unresolved-path"]++;
              else if (queue.listed) {
                if (!entry) unlisted++;
                else if (entry.cause) causes[entry.cause]++;
              }
              derivedState = entry?.state ?? "unknown";
            }
            if (derivedFilter !== null && derivedState !== derivedFilter) continue;
            rows.push({
              mission: mission.name,
              name: slice.name,
              nn: slice.nn,
              slug: slice.slug,
              id: slice.id,
              status: slice.status,
              ...(derivedState === null ? {} : { derivedState }),
              path: slice.absPath,
            });
            lines.push(`${mission.name}/${slice.name}    ${slice.id ?? "—"}    ${slice.status ?? "—"}${derivedState === null ? "" : `    ${derivedState}`}`);
          }
        }
        const of = `of ${considered} slices`;
        const warnings = [
          ...(queue?.warnings ?? []),
          ...(causes.missing > 0 ? [`The daemon reported no queue state for ${causes.missing} ${of} (an older daemon does not report it). Those slices show unknown.`] : []),
          ...(causes.unrecognized > 0 ? [`The daemon reported a queue state this CLI does not know for ${causes.unrecognized} ${of} (a newer daemon?). Those slices show unknown.`] : []),
          ...(causes["unreadable-counts"] > 0 ? [`The daemon could not read the queue counts for ${causes["unreadable-counts"]} ${of}. Those slices show unknown.`] : []),
          ...(causes["unresolved-path"] > 0 ? [`Could not establish the physical identity of ${causes["unresolved-path"]} ${of}. Those slices show unknown.`] : []),
          ...(unlisted > 0 ? [`${unlisted} ${of} are not in the daemon's list (a same-name slice can hide one, or the daemon can serve another workspace). Those slices show unknown.`] : []),
        ];
        if (!json) for (const warning of warnings) process.stderr.write(`Warning: ${warning}\n`);
        emit(out, { ok: true, count: rows.length, slices: rows, ...(warnings.length ? { warnings } : {}) }, json, lines.length === 0 ? ["(no slices)"] : lines);
      } catch (err) {
        fail(err, json, out);
      }
    });
  return cmd;
}

// ---------------------------------------------------------------------
// rig scope slice show
// ---------------------------------------------------------------------

function buildSliceShowCommand(): Command {
  return new Command("show")
    .description("Inspect a single slice (frontmatter + README + children)")
    .argument("<slice-path>", "Slice path (absolute, relative-to-substrate, or NN-slug)")
    .option("--mission <name>", "Hint mission when path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        const readme = slice.readmePath ? fs.readFileSync(slice.readmePath, "utf8") : null;
        const children = fs.readdirSync(slice.absPath, { withFileTypes: true })
          .map((e) => ({ name: e.name, kind: e.isDirectory() ? "dir" : "file" as const }));
        // FR-5: derive read-time trust from (stage x verified) — NEVER stored.
        const trust = deriveScopeTrust(slice.frontmatter);
        const parentWarnings: string[] = [];
        const scopeNodes = readParentScope(missionsRoot, { onInvalid: (message) => parentWarnings.push(message) });
        const childMissions = slice.id && scopeNodes.filter((node) => node.id === slice.id).length === 1 ? scopeNodes.filter((node) => node.kind === "mission" && node.parent === slice.id) : [];
        const payload = {
          ok: true,
          slice: {
            mission: slice.missionName,
            name: slice.name,
            id: slice.id,
            status: slice.status,
            path: slice.absPath,
            frontmatter: slice.frontmatter,
            trust,
            readme,
            children,
            childMissions,
            parentWarnings,
          },
        };
        if (json) {
          out.write(JSON.stringify(payload, null, 2) + "\n");
        } else {
          out.write(`Slice: ${slice.missionName}/${slice.name}\n`);
          out.write(`  id: ${slice.id ?? "—"}\n`);
          out.write(`  status: ${slice.status ?? "—"}\n`);
          out.write(formatTrustLine(trust));
          out.write(`  path: ${slice.absPath}\n`);
          out.write(`  children: ${children.length}\n`);
          for (const warning of parentWarnings) out.write(`  warning: ${warning}\n`);
          if (childMissions.length) out.write(`  child missions: ${childMissions.map((node) => node.name).join(", ")}\n`);
          if (readme) {
            out.write("\n--- README ---\n");
            out.write(readme);
            if (!readme.endsWith("\n")) out.write("\n");
          }
        }
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope slice create
// ---------------------------------------------------------------------

function buildSliceCreateCommand(): Command {
  return new Command("create")
    .description("Create a new slice with SPEC.md, slice.yaml, PROGRESS.md, PROOF.md, and proof/. Conventions SSOT: docs/reference/sdlc-conventions.md (installed: $OPENRIG_HOME/reference/sdlc-conventions.md).")
    .argument("<mission>", "Mission name")
    .argument("<slug>", "Short slug; the folder is <NN>-<slug>, NN being the mission's next slice number. A leading two-digit number, as in 01-build-cli, is read as that number, not kept in the slug")
    .option("--template <kind>", `Template: ${SLICE_TEMPLATE_KINDS.join(" | ")}`, "placeholder")
    .option("--title <text>", "Display title (defaults to titlecased slug)")
    .option("--intent <text>", "Authored intent stored in SPEC.md frontmatter (defaults to title)")
    .option("--depends-on <dot-id...>", "Advisory build-order dependencies on sibling slice dot-IDs")
    .option("--execution-depends-on <dot-id...>", "Build-order edges on sibling slice dot-IDs written to slice.yaml execution.depends_on, which proof readiness reads (not copied to SPEC.md)")
    .option("--readme-only", "Write progress_rail: readme-only in README frontmatter instead of scaffolding PROGRESS.md")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, rawSlug: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const kind = opts.template as SliceTemplateKind;
        if (!SLICE_TEMPLATE_KINDS.includes(kind)) {
          throw new ScopeCliError({
            fact: `Unknown --template kind "${kind}".`,
            consequence: "Slice not created.",
            action: `Pick one of: ${SLICE_TEMPLATE_KINDS.join(", ")}.`,
          });
        }
        const given = slugify(rawSlug);
        if (!given) {
          throw new ScopeCliError({
            fact: `Slug "${rawSlug}" reduces to empty after slugification.`,
            consequence: "Slice not created.",
            action: "Pick a slug containing letters or digits.",
          });
        }
        // A name in the folder's own shape (01-build-cli) carries a slice number, not a longer slug. The number is
        // still assigned in order below, so the folder is never numbered twice (01-01-build-cli).
        const numbered = /^(\d{2})-(.+)$/.exec(given);
        const slug = numbered ? numbered[2]! : given;
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName), strictOverride: true });
        const mission = findMission(missionsRoot, missionName);
        let nn = nextSliceNN(mission.absPath);
        const title = opts.title ?? titleFromSlug(slug);
        const intent = opts.intent ?? title;
        const missionId = ensureMissionId(mission, missionsRoot);
        let id = sliceIdFromMission(missionId, nn);
        const dependsOn = Array.isArray(opts.dependsOn) ? [...new Set(opts.dependsOn as string[])] : [];
        const executionDependsOn = Array.isArray(opts.executionDependsOn)
          ? [...new Set(opts.executionDependsOn as string[])]
          : undefined;
        const dependencyLists: Array<[flag: string, ids: string[]]> = [
          ["--depends-on", dependsOn],
          ["--execution-depends-on", executionDependsOn ?? []],
        ];
        // Validate before reserving any number, and again whenever the number changes. A
        // create keeps a number only if it claims it and then, holding the claim, finds no
        // slice folder or recorded ID with it. Otherwise it counts again. A claim stays.
        let sliceFolder: string;
        let sliceAbs: string;
        const countAgain = () => {
          nn = nextSliceNN(mission.absPath);
          id = sliceIdFromMission(missionId, nn);
        };
        for (;;) {
          validateSliceDependencies(id, missionId, dependencyLists, "Slice not created.");
          sliceFolder = `${pad2(nn)}-${slug}`;
          sliceAbs = path.join(mission.absPath, "slices", sliceFolder);
          try {
            if (fs.existsSync(sliceAbs)) {
              throw new ScopeCliError({
                fact: `Slice folder ${sliceAbs} already exists.`,
                consequence: "Refusing to overwrite.",
                action: "Pick a different slug, or rm -rf the existing folder first.",
              });
            }
            // Validate an explicit manifest before reserving an ordinal. The
            // post-scaffold write re-plans from the latest manifest and disk.
            planMissionMembershipAdd(
              mission.absPath, `slices/${pad2(nn)}-${slug}/slice.yaml`,
            );
          } catch (error) {
            // Another create can take the number after the count. Its folder or manifest
            // entry is then in the way, which is no reason to refuse this one.
            if (nextSliceNN(mission.absPath) === nn) throw error;
            countAgain();
            continue;
          }
          if (tryClaimSliceNN(mission.absPath, nn, `slices/${sliceFolder}/slice.yaml`)
            && !isSliceNNTaken(mission.absPath, nn)) break;
          countAgain();
        }
        const advisories: string[] = [];
        if (numbered && Number(numbered[1]) !== nn) {
          // Advisory only: the number is claimed, so a failed read falls back to the plain advisory.
          let holder: SliceInfo | undefined;
          try { holder = listSlices(mission, "all").find((slice) => slice.nn === Number(numbered[1])); }
          catch { holder = undefined; }
          advisories.push(holder
            ? `Slice number ${numbered[1]} is taken by ${holder.name} (${holder.absPath}), so this slice is ${pad2(nn)}; the ${numbered[1]}- was dropped from its name.`
            : `Slices are numbered in order, so this slice is ${pad2(nn)}; the ${numbered[1]}- was dropped from its name.`);
        }
        const createdDate = todayDateISO();
        const body = renderSliceTemplate(kind, {
          id,
          slice_number: pad2(nn),
          slug,
          mission: mission.name,
          title,
          created_date: createdDate,
          intent,
          depends_on: dependsOn,
        });
        const proofBody = renderSliceProofTemplate({ id, title, slice: sliceFolder, mission: mission.name });
        const readmePath = path.join(sliceAbs, "SPEC.md");
        const proofPath = path.join(sliceAbs, "PROOF.md");
        let scaffoldCompleted = false;
        try {
          // Persist the parent id before building the scaffold. Incomplete
          // scaffolds roll back; the ordinal remains reserved even then.
          ensureMissionIdPersisted(mission, missionsRoot);
          fs.mkdirSync(sliceAbs, { recursive: true });
          fs.mkdirSync(path.join(sliceAbs, "proof"), { recursive: true });
          // New scaffolds author SPEC.md; existing README-backed nodes are never rewritten.
          const readmeOnly = Boolean(opts.readmeOnly);
          if (readmeOnly) {
            const markerBody = body.replace(
              /^(---)(\r?\n)/,
              "$1$2progress_rail: readme-only$2",
            );
            fs.writeFileSync(readmePath, markerBody, "utf8");
          } else {
            fs.writeFileSync(readmePath, body, "utf8");
            const progressPath = path.join(sliceAbs, "PROGRESS.md");
            fs.writeFileSync(progressPath, renderSliceProgressTemplate(title), "utf8");
          }
          fs.writeFileSync(path.join(sliceAbs, "slice.yaml"), sliceManifest(executionDependsOn), "utf8");
          // Publish the completion sentinel only after its entire contents exist.
          const proofTemporary = `${proofPath}.openrig-${process.pid}.tmp`;
          fs.writeFileSync(proofTemporary, proofBody, { encoding: "utf8", flag: "wx" });
          fs.renameSync(proofTemporary, proofPath);
          scaffoldCompleted = true;
          await appendMissionMembership(mission.absPath, `slices/${sliceFolder}/slice.yaml`);
        } catch (error) {
          // PROOF.md is the final scaffold file. Once complete, leave this
          // pending registration available for a later creator to repair.
          if (!scaffoldCompleted) {
            fs.rmSync(sliceAbs, { recursive: true, force: true });
            // The parent identity may already be shared by another creator.
            // Rolling this child back must not undo it or authored parent edits.
          }
          throw error;
        }
        const payload = {
          ok: true,
          slice: {
            mission: mission.name,
            name: sliceFolder,
            id,
            path: sliceAbs,
            readmePath,
            template: kind,
            advisories,
          },
        };
        emit(out, payload, json, [
          `Created ${payload.slice.mission}/slices/${payload.slice.name}`,
          `  id: ${payload.slice.id}`,
          `  template: ${kind}`,
          `  path: ${payload.slice.path}`,
          ...advisories.map((advisory) => `  advisory: ${advisory}`),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope slice set / rig scope mission set (#3616)
// ---------------------------------------------------------------------

/** The manifest writer and the execution view's own reader, loaded only by the setters that need them. */
const scopeManifest = () => import("@openrig/daemon/scope-manifest");

type ScopeManifest = Awaited<ReturnType<typeof scopeManifest>>;

/** Edits one manifest with the shared writer; a file it can't edit is named, and nothing was written. */
function editScopeManifest(editor: ScopeManifest, file: string, edit: Parameters<ScopeManifest["editManifest"]>[1]): "written" | "unchanged" {
  try {
    return editor.editManifest(file, edit);
  } catch (err) {
    if (!(err instanceof editor.ManifestEditError)) throw err;
    throw new ScopeCliError({ fact: `${err.message}.`, consequence: "Nothing was written.", action: "Fix the file, then run this again." });
  }
}

function idListOption(raw: unknown): string[] {
  return [...new Set(String(raw).split(",").map((id) => id.trim()).filter(Boolean))];
}

function buildSliceSetCommand(): Command {
  return new Command("set")
    .description("Set a slice's planned owners or build-order edges in its slice.yaml, keeping everything else in the file, then show what the execution view reads")
    .argument("<slice>", "Slice path (absolute, relative-to-substrate, or NN-slug)")
    .option("--mission <name>", "Hint mission when the slice is just NN-slug")
    .option("--owner <component=member@rig...>", "A component's planned owner in sdlc.components[] (planned metadata the execution view shows, not a queue assignment)")
    .option("--clear-owner <component...>", "Remove a component's planned owner")
    .option("--execution-depends-on <dot-id...>", "Replace execution.depends_on, the build-order edges proof readiness reads, with these sibling slice dot-IDs")
    .option("--clear-execution-depends-on", "Remove execution.depends_on")
    .option("--json", "Machine-readable output")
    .action(async (target: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const owners = ((opts.owner ?? []) as string[]).map((raw) => {
          const at = raw.indexOf("=");
          const [component, owner] = [raw.slice(0, Math.max(at, 0)).trim(), raw.slice(at + 1).trim()];
          if (at < 0 || !component || !owner) {
            throw new ScopeCliError({ fact: `--owner "${raw}" is not <component>=<member>@<rig>.`, consequence: "Nothing was written.", action: "Pass --owner <component>=<member>@<rig>, for example --owner build=dev-impl@my-rig." });
          }
          return { component, owner };
        });
        const clearOwners = (opts.clearOwner ?? []) as string[];
        const dependsOn = Array.isArray(opts.executionDependsOn) ? [...new Set(opts.executionDependsOn as string[])] : undefined;
        const clearDependsOn = Boolean(opts.clearExecutionDependsOn);
        if (dependsOn && clearDependsOn) {
          throw new ScopeCliError({ fact: "--execution-depends-on and --clear-execution-depends-on were both passed.", consequence: "Nothing was written.", action: "Pass one of them." });
        }
        if (!owners.length && !clearOwners.length && !dependsOn && !clearDependsOn) {
          throw new ScopeCliError({ fact: "Nothing to set.", consequence: "Nothing was written.", action: "Pass --owner, --clear-owner, --execution-depends-on or --clear-execution-depends-on." });
        }
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, strictOverride: true, targetPath: target });
        const slice = findSlice(missionsRoot, target, opts.mission ?? null);
        const manifestPath = path.join(slice.absPath, "slice.yaml");
        if (!fs.existsSync(manifestPath)) {
          throw new ScopeCliError({ fact: `Slice ${slice.missionName}/${slice.name} has no slice.yaml, where these fields are read from.`, consequence: "Nothing was written.", action: "Add its slice.yaml (rig scope slice create writes one for a new slice), then run this again." });
        }
        if (dependsOn) {
          if (!slice.id) {
            throw new ScopeCliError({ fact: `Slice ${slice.missionName}/${slice.name} declares no dot-ID, so its sibling edges can't be checked.`, consequence: "Nothing was written.", action: "Add its id to the slice's SPEC.md frontmatter, then run this again." });
          }
          validateSliceDependencies(slice.id, ensureMissionId(findMission(missionsRoot, slice.missionName), missionsRoot),
            [["--execution-depends-on", dependsOn]], "Nothing was written.");
        }
        const editor = await scopeManifest();
        const ownerless: string[] = [];
        const outcome = editScopeManifest(editor, manifestPath, (doc) => {
          for (const { component, owner } of owners) editor.setPlannedOwner(doc, component, owner);
          for (const component of clearOwners) if (!editor.clearPlannedOwner(doc, component)) ownerless.push(component);
          if (dependsOn) editor.setExecutionDependsOn(doc, dependsOn);
          if (clearDependsOn) editor.setExecutionDependsOn(doc, null);
        });
        // What the execution view now reads for this slice, from its own reader.
        const arrangement = editor.readPlannedArrangement(missionsRoot, slice.missionName);
        const served = arrangement.state === "valid" ? arrangement.slices.find((entry) => entry.dir === slice.name) ?? null : null;
        const lines = [`slice.yaml ${outcome}: ${manifestPath}`];
        for (const component of ownerless) lines.push(`No planned owner to clear for component ${component}.`);
        if (arrangement.state === "missing") lines.push(`The execution view reads no arrangement for mission ${slice.missionName}: it has no mission.yaml.`);
        else if (arrangement.state === "malformed") lines.push(`The execution view can't read mission ${slice.missionName}'s arrangement (${arrangement.warning}), so it shows none of these fields.`);
        else if (!served) lines.push(`The execution view doesn't read this slice.yaml: the slice isn't an active member of mission ${slice.missionName}'s composition.`);
        else {
          lines.push(`Planned owners, as the execution view reads them: ${served.plannedOwners.map((p) => `${p.component} → ${p.owner}`).join(", ") || "none"}`);
          lines.push(`Build-order edges (execution.depends_on): ${served.dependsOn ? served.dependsOn.join(", ") || "none (recorded as [])" : "not recorded"}`);
        }
        // Edges are proof readiness's to read: say what it now makes of them, a cycle or an unknown sibling included.
        const readinessIssues = dependsOn || clearDependsOn ? editor.readMissionReadiness(findMission(missionsRoot, slice.missionName).absPath).issues : [];
        for (const issue of readinessIssues) lines.push(`Proof readiness can't read this mission's edges now: ${issue}`);
        if (owners.length) lines.push("A planned owner is metadata for the execution view: no queue row is assigned.");
        emit(out, {
          ok: true,
          slice: { mission: slice.missionName, name: slice.name, id: slice.id, path: slice.absPath },
          manifest: manifestPath,
          outcome,
          ownerless,
          readinessIssues,
          served: arrangement.state === "valid" ? served : { state: arrangement.state, ...(arrangement.state === "malformed" ? { warning: arrangement.warning } : {}) },
        }, json, lines);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionSetCommand(): Command {
  return new Command("set")
    .description("Set a mission's waves in its mission.yaml or its status, keeping everything else in the file, then show what the readers now serve")
    .argument("<mission>", "Mission name")
    .option("--wave <id>", "The wave to set in arrangement.waves (added when absent; its other keys and the other waves are kept)")
    .option("--slices <dot-ids>", "Comma-separated slice dot-IDs for --wave")
    .option("--lane <name>", "Set this lane of a lane-shaped --wave instead of its own slices list")
    .option("--status <word>", "metadata.status; active and release-candidate count toward project readiness. A label, not proof of completion")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const wave = typeof opts.wave === "string" ? opts.wave.trim() : undefined;
        const status = typeof opts.status === "string" ? opts.status.trim() : undefined;
        if (wave === undefined && status === undefined) {
          throw new ScopeCliError({ fact: "Nothing to set.", consequence: "Nothing was written.", action: "Pass --wave <id> --slices <ids>, or --status <word>." });
        }
        if ((wave === undefined) !== (opts.slices === undefined) || (opts.lane !== undefined && wave === undefined) || wave === "") {
          throw new ScopeCliError({ fact: "--wave and --slices go together (with --lane for a lane-shaped wave).", consequence: "Nothing was written.", action: "Pass --wave <id> --slices <ids>, adding --lane <name> for one lane." });
        }
        if (status === "" || (status && /[\r\n]/.test(status))) {
          throw new ScopeCliError({ fact: "--status must be one non-empty word or line.", consequence: "Nothing was written.", action: "Pass --status <word>, for example --status active." });
        }
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName), strictOverride: true });
        const mission = findMission(missionsRoot, missionName);
        const manifestPath = path.join(mission.absPath, "mission.yaml");
        const editor = await scopeManifest();
        const lines: string[] = [];
        const payload: Record<string, unknown> = { ok: true, mission: mission.name, path: mission.absPath };
        if (wave !== undefined) {
          if (!fs.existsSync(manifestPath)) {
            throw new ScopeCliError({ fact: `Mission ${mission.name} has no mission.yaml, where waves are read from (arrangement.waves).`, consequence: "Nothing was written.", action: "Add its mission.yaml (rig scope mission create writes one for a new mission), then run this again." });
          }
          const slices = idListOption(opts.slices);
          const lane = typeof opts.lane === "string" ? opts.lane.trim() : undefined;
          let shapeConflict: string | undefined;
          const outcome = editScopeManifest(editor, manifestPath, (doc) => { shapeConflict = editor.setWave(doc, wave, slices, lane).shapeConflict; });
          if (shapeConflict) {
            throw new ScopeCliError({ fact: shapeConflict, consequence: "mission.yaml was not changed.", action: lane ? "Drop --lane to set the wave's own slices list." : "Name the lane with --lane <name>." });
          }
          lines.push(`mission.yaml ${outcome}: ${manifestPath}`);
          // Where the execution view now places each slice, from its own reader.
          const arrangement = editor.readPlannedArrangement(missionsRoot, mission.name);
          const notes: string[] = [];
          if (arrangement.state === "valid") {
            const placed = arrangement.slices.filter((entry) => entry.wave === wave).map((entry) => entry.id ?? entry.dir);
            lines.push(`Wave ${wave}, as the execution view reads it: ${placed.join(", ") || "no slices"}`);
            for (const id of slices) {
              const entry = arrangement.slices.find((candidate) => candidate.id === id);
              if (!entry) notes.push(`${id} matches no active slice's dot-ID in this mission, so the view places nothing for it.`);
              else if (entry.wave !== wave) notes.push(`${id} names wave ${entry.wave} in its own slice.yaml execution.wave, which the view reads first.`);
            }
            payload.wave = { id: wave, outcome, slices: placed };
          } else {
            notes.push(`The execution view can't read this mission's arrangement${arrangement.state === "malformed" ? ` (${arrangement.warning})` : ""}, so it shows no waves.`);
            payload.wave = { id: wave, outcome, served: arrangement };
          }
          lines.push(...notes, "A wave is composition for the execution view, not dispatch: no queue row is created.");
          (payload.wave as Record<string, unknown>).notes = notes;
        }
        if (status !== undefined) {
          let written: Awaited<ReturnType<typeof writeStatusThroughDaemon>>;
          try {
            written = await writeStatusThroughDaemon(editor, mission, status);
          } catch (err) {
            // A wave written above stays written, so "Nothing was written" would be false.
            const wave = payload.wave as { id: string; outcome: string } | undefined;
            if (err instanceof ScopeCliError && wave?.outcome === "written") {
              const statusOutcome = err.consequence === "Nothing was written." ? "The status was not written." : err.consequence;
              throw new ScopeCliError({ fact: err.fact, consequence: `${statusOutcome} Wave ${wave.id} was: ${manifestPath}.`, action: err.action });
            }
            throw err;
          }
          const served = written.served;
          lines.push(`Status ${written.outcome}${written.via === "here" ? ` (written here: ${written.reason}; a running daemon's slice list can show the earlier word for up to a minute)` : ""}.`);
          lines.push(`Status, as the readers now serve it: ${served.status ?? "none"}. ${served.countsTowardReadiness ? "It counts toward project readiness." : "It doesn't count toward project readiness (only active and release-candidate do)."} A status is a label: readiness is judged separately.`);
          payload.status = { requested: status, ...written };
        }
        emit(out, payload, json, lines);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

/** A status goes through the daemon, which writes it with the same writer and refreshes the slice list's cached word.
 *  A daemon that doesn't answer, or predates the route, leaves it to be written here. */
async function writeStatusThroughDaemon(editor: ScopeManifest, mission: MissionInfo, status: string): Promise<{
  outcome: "written" | "unchanged"; via: "daemon" | "here"; reason?: string; served: { status: string | null; countsTowardReadiness: boolean };
}> {
  const here = (reason: string) => {
    let outcome: "written" | "unchanged";
    try {
      outcome = editor.writeMissionStatus(mission.absPath, status);
    } catch (err) {
      if (!(err instanceof editor.ManifestEditError)) throw err;
      throw new ScopeCliError({ fact: `${err.message}.`, consequence: "Nothing was written.", action: "Fix the file, then run this again." });
    }
    return { outcome, via: "here" as const, reason, served: editor.servedMissionStatus(mission.absPath) };
  };
  const daemon = await getDaemonStatus(realDeps());
  if (!daemonMayAnswer(daemon)) return here("no daemon answered");
  const res = await new DaemonClient(getDaemonUrl(daemon)).post<Record<string, unknown>>(
    `/api/missions/${encodeURIComponent(mission.name)}/status`, { status, missionPath: mission.absPath });
  const data = (res.data ?? {}) as { error?: string; message?: string; outcome?: "written" | "unchanged"; served?: { status: string | null; countsTowardReadiness: boolean } };
  if (res.status < 400 && data.outcome && data.served) return { outcome: data.outcome, via: "daemon", served: data.served };
  // A daemon answers an /api path it has no route for with 404 { error: "not_found", path }, so this is a daemon that
  // predates the route. The route's own 404 is mission_not_found, and that one is reported below.
  if (res.status === 404 && data.error === "not_found") return here("the running daemon has no status route; it predates this command");
  if (typeof data.error === "string") {
    throw new ScopeCliError({ fact: `The daemon didn't write the status (${data.error}): ${data.message ?? "no detail"}.`, consequence: "Nothing was written.", action: "Fix the named issue and run this again." });
  }
  throw new ScopeCliError({ fact: `The running daemon answered ${res.status} without a status result.`,
    consequence: "No local fallback was written; the daemon's write outcome is unknown.", action: "Run it again; a status that was already written is reported as unchanged." });
}

// ---------------------------------------------------------------------
// rig scope slice ship
// ---------------------------------------------------------------------

function buildSliceShipCommand(): Command {
  return new Command("ship")
    .description("Ship a slice to a release mission (preserves git history)")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .argument("<release-mission>", "Target release mission name")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, releaseMission: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        const target = findMission(missionsRoot, releaseMission);
        if (target.name === slice.missionName) {
          throw new ScopeCliError({ fact: "Source and release mission are the same.", consequence: "Slice not shipped.", action: "Choose a different release mission." });
        }
        const targetSlicesDir = path.join(target.absPath, "slices");
        const newNN = nextSliceNN(target.absPath);
        const slug = slice.slug ?? slugify(slice.name);
        const newName = `${pad2(newNN)}-${slug}`;
        const destAbs = path.join(targetSlicesDir, newName);
        const sourceMission = findMission(missionsRoot, slice.missionName);
        const edits = [
          planMissionMembershipRemove(sourceMission.absPath, sliceManifestRef(sourceMission.absPath, slice.absPath)),
          planMissionMembershipAdd(target.absPath, `slices/${newName}/slice.yaml`, nextMissionMembershipOrder(target.absPath)),
        ].filter((edit): edit is MissionCompositionEdit => edit !== null);
        const originalNode = slice.readmePath ? fs.readFileSync(slice.readmePath, "utf8") : null;
        const originalTargetNode = target.readmePath ? fs.readFileSync(target.readmePath, "utf8") : null;
        applyMissionCompositionEdits(edits);
        let moveResult: ReturnType<typeof moveSlice> | null = null;
        try {
          moveResult = moveSlice(slice.absPath, destAbs);
          const targetId = ensureMissionIdPersisted(target, missionsRoot);
          const newSliceId = sliceIdFromMission(targetId, newNN);
          const newReadme = resolveNodeFile(destAbs);
          if (newReadme) {
            updateFrontmatter(newReadme, {
              id: newSliceId,
              mission: target.name,
              status: `shipped-to-${target.name}`,
              "shipped-on": todayDateISO(),
              "shipped-from": slice.missionName,
            });
          }
          const { usedGit, repoRoot } = moveResult;
          emit(out, {
            ok: true,
            shipped: {
              from: { mission: slice.missionName, name: slice.name, id: slice.id },
              to: { mission: target.name, name: newName, id: newSliceId, path: destAbs },
              git: { usedGit, repoRoot },
            },
          }, json, [
            `Shipped ${slice.missionName}/${slice.name} → ${target.name}/slices/${newName}`,
            `  id: ${newSliceId}`,
            `  git: ${usedGit ? "git mv" : "fs.rename (not in a git repo)"}`,
          ]);
        } catch (error) {
          if (moveResult) rollbackMovedSlice(slice.absPath, destAbs, moveResult);
          if (originalNode !== null && slice.readmePath) fs.writeFileSync(slice.readmePath, originalNode, "utf8");
          if (originalTargetNode !== null && target.readmePath) fs.writeFileSync(target.readmePath, originalTargetNode, "utf8");
          rollbackComposition(edits);
          throw error;
        }
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope slice close
// ---------------------------------------------------------------------

/** How many judgment files the slice records, or `null` when the judgments folder cannot be read (unknown, not zero).
 *  A folder that does not exist records none. */
function countRecordedSliceJudgments(sliceAbsPath: string): number | null {
  const judgmentsDir = path.join(sliceAbsPath, "proof", "judgments");
  try {
    return fs.readdirSync(judgmentsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .length;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

function buildSliceCloseCommand(): Command {
  return new Command("close")
    .description("Close a slice (move to <mission>/closed/ by default, or update status in place with --in-place)")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .requiredOption("--reason <reason>", `Closure reason: ${CLOSE_REASONS.join(" | ")}`)
    .option("--in-place", "Keep the slice under <mission>/slices/ instead of moving to <mission>/closed/")
    .option("--note <text>", "Optional closure note")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const inPlace = Boolean(opts.inPlace);
        const reason = opts.reason as CloseReason;
        if (!CLOSE_REASONS.includes(reason)) {
          throw new ScopeCliError({
            fact: `Unknown --reason "${reason}".`,
            consequence: "Slice not closed.",
            action: `Pick one of: ${CLOSE_REASONS.join(", ")}.`,
          });
        }
        if (!inPlace && reason === "delivered") {
          throw new ScopeCliError({
            fact: `--reason "delivered" requires --in-place.`,
            consequence: "Slice not closed; moving to closed/ is reserved for non-delivery closures.",
            action: `Pass --in-place with --reason delivered, or use rig scope slice ship, or pick a non-delivery reason (${NON_DELIVERY_CLOSE_REASONS.join(", ")}).`,
          });
        }
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        const mission = findMission(missionsRoot, slice.missionName);
        const closedDir = path.join(mission.absPath, "closed");
        const judgmentCount = countRecordedSliceJudgments(slice.absPath);

        if (inPlace) {
          const resolvedSliceAbs = path.resolve(slice.absPath);
          const resolvedClosedDir = path.resolve(closedDir);
          if (resolvedSliceAbs === resolvedClosedDir || resolvedSliceAbs.startsWith(`${resolvedClosedDir}${path.sep}`)) {
            throw new ScopeCliError({
              fact: `Slice "${slice.name}" is already under ${slice.missionName}/closed/.`,
              consequence: "Slice not closed in place.",
              action: "Inspect the slice under closed/, or move it back under slices/ before updating in place.",
            });
          }
          if (!slice.readmePath) {
            throw new ScopeCliError({
              fact: `Slice "${slice.name}" at ${slice.absPath} has no SPEC.md or README.md.`,
              consequence: "Cannot record in-place closure status without a slice node file.",
              action: "Repair or add SPEC.md before closing --in-place.",
            });
          }
          const targetStatus = reason === "delivered" ? "done" : `closed-${reason}`;
          const compositionEdit = planMissionMembershipSetActive(
            mission.absPath,
            sliceManifestRef(mission.absPath, slice.absPath),
            reason === "delivered",
          );
          const edits = compositionEdit ? [compositionEdit] : [];
          const nodePath = slice.readmePath;
          const originalNode = fs.readFileSync(nodePath, "utf8");
          const progressPath = path.join(slice.absPath, "PROGRESS.md");
          let originalProgress: string | null = null;
          try {
            originalProgress = fs.readFileSync(progressPath, "utf8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          // The slice indexer lets PROGRESS.md override the node file, so a status it reads there is reconciled too.
          const shouldReconcileProgressStatus = originalProgress !== null && indexerReadsStatusIn(originalProgress);

          applyMissionCompositionEdits(edits);
          let attemptedProgressWrite = false;
          let readBackMismatch: ScopeCliError | null = null;
          try {
            const updates: Record<string, unknown> = {
              status: targetStatus,
              "closed-on": todayDateISO(),
            };
            if (opts.note) updates["closure-note"] = opts.note;
            updateFrontmatter(nodePath, updates);
            if (shouldReconcileProgressStatus) {
              attemptedProgressWrite = true;
              updateFrontmatter(progressPath, { status: targetStatus });
            }
            // Read the status back the way the slice indexer does; a shape that reads differently rolls everything back.
            const readBack = readIndexerSliceStatus(slice.absPath);
            if (readBack.status !== targetStatus) {
              const readFile = readBack.file ?? nodePath;
              readBackMismatch = new ScopeCliError({
                fact: `After writing status "${targetStatus}", the slice indexer reads ${readBack.status === null ? "no status" : `"${readBack.status}"`} from ${readFile}.`,
                consequence: "In-place closure refused.",
                action: `Give ${path.basename(readFile)} one top-level scalar "status:" line, with no inline "#" comment and no duplicate or nested "status:" entry, or close without --in-place, then retry.`,
              });
              throw readBackMismatch;
            }
          } catch (error) {
            const rollbackFailures: string[] = [];
            try {
              fs.writeFileSync(nodePath, originalNode, "utf8");
            } catch (rbErr) {
              rollbackFailures.push(
                `restore ${nodePath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
              );
            }
            if (attemptedProgressWrite && originalProgress !== null) {
              try {
                fs.writeFileSync(progressPath, originalProgress, "utf8");
              } catch (rbErr) {
                rollbackFailures.push(
                  `restore ${progressPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
                );
              }
            }
            if (edits.length > 0) {
              try {
                rollbackComposition(edits);
              } catch (rbErr) {
                rollbackFailures.push(
                  `rollback mission composition: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
                );
              }
            }
            if (rollbackFailures.length > 0) {
              if (error instanceof ScopeCliError) {
                // Never promise restoration here: the slice may be left partly changed, and the failures below say where.
                const stateKnown = error === readBackMismatch
                  ? ` Rollback did NOT complete (${rollbackFailures.join("; ")}). The slice's files and ${path.join(mission.absPath, "mission.yaml")} may be partly changed and their current state is unknown.`
                  : ` (rollback failure(s): ${rollbackFailures.join("; ")})`;
                throw new ScopeCliError({
                  fact: error.fact,
                  consequence: `${error.consequence}${stateKnown}`,
                  action: error === readBackMismatch
                    ? `Inspect ${nodePath}, ${progressPath} and ${path.join(mission.absPath, "mission.yaml")} and repair any leftover change before closing this slice again. ${error.action}`
                    : error.action,
                });
              }
              const origMessage = error instanceof Error ? error.message : String(error);
              throw new Error(
                `${origMessage} (rollback failure(s): ${rollbackFailures.join("; ")})`,
                { cause: error },
              );
            }
            if (error instanceof ScopeCliError && error === readBackMismatch) {
              throw new ScopeCliError({
                fact: error.fact,
                consequence: "In-place closure rolled back: every file it changed was restored, so readers cannot disagree about this slice's status.",
                action: error.action,
              });
            }
            throw error;
          }
          emit(out, {
            ok: true,
            closed: {
              mission: slice.missionName,
              name: slice.name,
              id: slice.id,
              reason,
              status: targetStatus,
              inPlace: true,
              note: opts.note ?? null,
              path: slice.absPath,
              git: { usedGit: false, repoRoot: null },
              proofApplicability: {
                evaluated: false,
                changed: null,
                pathPreserved: true,
                receiptFilesPreserved: true,
                judgmentCount,
              },
            },
          }, json, [
            `Closed ${slice.missionName}/${slice.name} in place (${targetStatus})`,
            `  reason: ${reason}`,
            `  status: ${targetStatus}`,
            `  path: ${slice.absPath}`,
            ...(judgmentCount === null
              ? ["  proof: judgment folder could not be read (judgment count unknown; applicability not evaluated; run rig proof show to check current readiness)"]
              : judgmentCount > 0
                ? [`  proof: ${judgmentCount} recorded judgment file(s) kept in place (applicability not evaluated; run rig proof show to check current readiness)`]
                : []),
          ]);
          return;
        }

        const destName = slice.name;
        const destAbs = path.join(closedDir, destName);
        const compositionEdit = planMissionMembershipRemove(
          mission.absPath,
          sliceManifestRef(mission.absPath, slice.absPath),
        );
        const edits = compositionEdit ? [compositionEdit] : [];
        const originalNode = slice.readmePath ? fs.readFileSync(slice.readmePath, "utf8") : null;
        applyMissionCompositionEdits(edits);
        let moveResult: ReturnType<typeof moveSlice> | null = null;
        try {
          moveResult = moveSlice(slice.absPath, destAbs);
        } catch (error) {
          rollbackComposition(edits);
          throw error;
        }
        const { usedGit, repoRoot } = moveResult;
        const newReadme = resolveNodeFile(destAbs);
        const targetStatus = `closed-${reason}`;
        try {
          if (newReadme) {
            const updates: Record<string, unknown> = {
              status: targetStatus,
              "closed-on": todayDateISO(),
            };
            if (opts.note) updates["closure-note"] = opts.note;
            updateFrontmatter(newReadme, updates);
          }
        } catch (error) {
          rollbackMovedSlice(slice.absPath, destAbs, moveResult);
          if (originalNode !== null && slice.readmePath) fs.writeFileSync(slice.readmePath, originalNode, "utf8");
          rollbackComposition(edits);
          throw error;
        }
        emit(out, {
          ok: true,
          closed: {
            mission: slice.missionName,
            name: destName,
            id: slice.id,
            reason,
            status: targetStatus,
            inPlace: false,
            note: opts.note ?? null,
            path: destAbs,
            git: { usedGit, repoRoot },
            proofApplicability: {
              evaluated: false,
              changed: judgmentCount === null ? null : judgmentCount > 0,
              pathPreserved: false,
              receiptFilesPreserved: true,
              judgmentCount,
            },
          },
        }, json, [
          `Closed ${slice.missionName}/${slice.name} → ${slice.missionName}/closed/${destName}`,
          `  reason: ${reason}`,
          `  git: ${usedGit ? "git mv" : "fs.rename (not in a git repo)"}`,
          ...(judgmentCount === null
            ? ["  proof: judgment folder could not be read, so recorded judgments (if any) now read unknown after path move (use --in-place to keep slice path in place; accepted proof still requires unchanged item, policy, and cited evidence)"]
            : judgmentCount > 0
              ? [`  proof: ${judgmentCount} recorded judgment(s) now read unknown after path move (use --in-place to keep slice path in place; accepted proof still requires unchanged item, policy, and cited evidence)`]
              : []),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope slice move
// ---------------------------------------------------------------------

function buildSliceMoveCommand(): Command {
  return new Command("move")
    .description("Move a slice between missions (re-numbers in destination)")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .argument("<dest-mission>", "Destination mission name")
    .option("--mission <name>", "Hint source mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, destMission: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        const target = findMission(missionsRoot, destMission);
        if (target.name === slice.missionName) {
          throw new ScopeCliError({ fact: "Source and destination mission are the same.", consequence: "Slice not moved.", action: "Choose a different destination mission." });
        }
        const targetSlicesDir = path.join(target.absPath, "slices");
        const newNN = nextSliceNN(target.absPath);
        const slug = slice.slug ?? slugify(slice.name);
        const newName = `${pad2(newNN)}-${slug}`;
        const destAbs = path.join(targetSlicesDir, newName);
        const sourceMission = findMission(missionsRoot, slice.missionName);
        // Cross-mission dependencies cannot remain sibling edges. Name affected dependents at the move.
        const dependencyWarnings = slice.id === null ? [] : listSlices(sourceMission, "all")
          .filter((sibling) => sibling.absPath !== slice.absPath
            && Array.isArray(sibling.frontmatter.depends_on)
            && sibling.frontmatter.depends_on.includes(slice.id))
          .map((sibling) => `${sibling.id ?? sibling.name} still has depends_on ${slice.id}; the moved slice is no longer a sibling. Review depends_on in ${sibling.readmePath ?? sibling.absPath}.`);
        const edits = [
          planMissionMembershipRemove(sourceMission.absPath, sliceManifestRef(sourceMission.absPath, slice.absPath)),
          planMissionMembershipAdd(target.absPath, `slices/${newName}/slice.yaml`, nextMissionMembershipOrder(target.absPath)),
        ].filter((edit): edit is MissionCompositionEdit => edit !== null);
        const originalNode = slice.readmePath ? fs.readFileSync(slice.readmePath, "utf8") : null;
        const originalTargetNode = target.readmePath ? fs.readFileSync(target.readmePath, "utf8") : null;
        applyMissionCompositionEdits(edits);
        let moveResult: ReturnType<typeof moveSlice> | null = null;
        try {
          moveResult = moveSlice(slice.absPath, destAbs);
          const targetId = ensureMissionIdPersisted(target, missionsRoot);
          const newSliceId = sliceIdFromMission(targetId, newNN);
          const newReadme = resolveNodeFile(destAbs);
          if (newReadme) {
            updateFrontmatter(newReadme, {
              id: newSliceId,
              mission: target.name,
              "moved-on": todayDateISO(),
              "moved-from": slice.missionName,
            });
          }
          const { usedGit, repoRoot } = moveResult;
          emit(out, {
            ok: true,
            warnings: dependencyWarnings,
            moved: {
              from: { mission: slice.missionName, name: slice.name, id: slice.id },
              to: { mission: target.name, name: newName, id: newSliceId, path: destAbs },
              git: { usedGit, repoRoot },
            },
          }, json, [
            `Moved ${slice.missionName}/${slice.name} → ${target.name}/slices/${newName}`,
            `  id: ${newSliceId}`,
            `  git: ${usedGit ? "git mv" : "fs.rename (not in a git repo)"}`,
            ...dependencyWarnings.map((warning) => `Warning: ${warning}`),
          ]);
        } catch (error) {
          if (moveResult) rollbackMovedSlice(slice.absPath, destAbs, moveResult);
          if (originalNode !== null && slice.readmePath) fs.writeFileSync(slice.readmePath, originalNode, "utf8");
          if (originalTargetNode !== null && target.readmePath) fs.writeFileSync(target.readmePath, originalTargetNode, "utf8");
          rollbackComposition(edits);
          throw error;
        }
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope mission ls / show / create
// ---------------------------------------------------------------------

function buildMissionLsCommand(): Command {
  return new Command("ls")
    .description("List missions (top-level folders with SPEC.md or a legacy README.md)")
    .option("--json", "Machine-readable output")
    .action(async (opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace });
        const missions = listMissions(missionsRoot);
        const rows = missions.map((m) => ({
          name: m.name,
          id: m.id,
          path: m.absPath,
          activeSliceCount: m.activeSliceCount,
          shippedSliceCount: m.shippedSliceCount,
          closedSliceCount: m.closedSliceCount,
        }));
        emit(out, { ok: true, count: rows.length, missions: rows }, json,
          rows.length === 0
            ? ["(no missions)"]
            : rows.map((r) => `${r.name}    ${r.id ?? "—"}    active=${r.activeSliceCount}  shipped=${r.shippedSliceCount}  closed=${r.closedSliceCount}`),
        );
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionShowCommand(): Command {
  return new Command("show")
    .description("Inspect a single mission")
    .argument("<mission>", "Mission name")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const mission = findMission(missionsRoot, missionName);
        const readme = mission.readmePath ? fs.readFileSync(mission.readmePath, "utf8") : null;
        const slices = listSlices(mission, "all").map((s) => ({
          name: s.name, id: s.id, status: s.status, nn: s.nn,
        }));
        // FR-5: derive read-time trust from (stage x verified) — NEVER stored.
        const trust = deriveScopeTrust(mission.frontmatter);
        const parentWarnings: string[] = [];
        const scopeNodes = readParentScope(missionsRoot, { onInvalid: (message) => parentWarnings.push(message) });
        const own = scopeNodes.find((node) => node.kind === "mission" && node.path === mission.absPath);
        const parentMatches = own?.parent ? scopeNodes.filter((node) => node.id === own.parent) : [];
        const parent = parentMatches.length === 1 ? parentMatches[0] : null;
        const parentChain: typeof scopeNodes = [];
        let parentGap: string | null = null;
        const seenParents = new Set<string>();
        let currentParent = own;
        while (currentParent?.parent) {
          const matches = scopeNodes.filter((node) => node.id === currentParent!.parent);
          if (matches.length !== 1) { parentGap = `${currentParent.parent} does not resolve uniquely`; break; }
          const next = matches[0]!;
          if (seenParents.has(next.id!) || next.id === own?.id) { parentGap = `cycle at ${next.id}`; break; }
          seenParents.add(next.id!);
          parentChain.push(next);
          if (next.kind === "slice") {
            const owners = scopeNodes.filter((node) => node.kind === "mission" && node.id === next.missionId);
            if (owners.length !== 1) { parentGap = `${next.missionId} does not resolve uniquely`; break; }
            currentParent = owners[0];
          } else currentParent = next;
        }
        const childMissions = mission.id && scopeNodes.filter((node) => node.id === mission.id).length === 1 ? scopeNodes.filter((node) => node.kind === "mission" && node.parent === mission.id) : [];
        const payload = {
          ok: true,
          mission: {
            name: mission.name,
            id: mission.id,
            path: mission.absPath,
            activeSliceCount: mission.activeSliceCount,
            shippedSliceCount: mission.shippedSliceCount,
            closedSliceCount: mission.closedSliceCount,
            frontmatter: mission.frontmatter,
            trust,
            readme,
            slices,
            parent,
            parentId: own?.parent ?? null,
            parentChain,
            parentGap,
            parentWarnings,
            childMissions,
          },
        };
        if (json) {
          out.write(JSON.stringify(payload, null, 2) + "\n");
        } else {
          out.write(`Mission: ${mission.name}\n`);
          out.write(`  id: ${mission.id ?? "—"}\n`);
          if (own?.parent) out.write(`  parent: ${parent?.name ?? own.parent} (${own.parent})\n`);
          for (const warning of parentWarnings) out.write(`  warning: ${warning}\n`);
          if (childMissions.length) out.write(`  child missions: ${childMissions.map((node) => node.name).join(", ")}\n`);
          out.write(formatTrustLine(trust));
          out.write(`  active slices: ${mission.activeSliceCount}\n`);
          out.write(`  shipped slices: ${mission.shippedSliceCount}\n`);
          out.write(`  closed slices: ${mission.closedSliceCount}\n`);
          out.write(`  path: ${mission.absPath}\n`);
          if (readme) {
            out.write(`\n--- ${path.basename(mission.readmePath!)} ---\n`);
            out.write(readme);
            if (!readme.endsWith("\n")) out.write("\n");
          }
        }
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function resolveMissionCreateRoot(override: string | null | undefined, advisories: string[]): string {
  const selected = override ?? process.env.OPENRIG_WORK_ROOT;
  if (!selected) return resolveMissionsRoot({ allowMissingProjectMissions: true });

  const candidate = path.isAbsolute(selected) ? selected : path.resolve(process.cwd(), selected);
  const childMissionsRoot = path.join(candidate, "missions");
  const hasChildMissionsRoot =
    fs.existsSync(childMissionsRoot) && fs.statSync(childMissionsRoot).isDirectory();
  // A folder named missions with a project.yaml is a project, as mission show reads it (resolveMissionsRoot), so create
  // writes where show and slice create look.
  const directMissionsRoot = path.basename(candidate) === "missions" && !hasChildMissionsRoot && !fs.existsSync(path.join(candidate, "project.yaml"));
  const workspaceRoot = directMissionsRoot ? path.dirname(candidate) : candidate;
  // A named workspace that doesn't exist is refused, not created: a mistyped path would otherwise start a new tree
  // there. The configured root is never used in its place (#70).
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    const source = override ? "--workspace" : "OPENRIG_WORK_ROOT";
    throw new ScopeCliError({
      fact: `The workspace named by ${source} is not an existing directory: ${workspaceRoot}.`,
      consequence: "Mission not created; the configured workspace was NOT used as a fallback.",
      action: `Point ${source} at an existing workspace, or create ${workspaceRoot} first.`,
    });
  }

  // A named workspace uses its project.yaml missions.root, as work positions do; a named missions folder is used as is.
  const missionsRoot = directMissionsRoot ? candidate : readProjectMissionsRoot(workspaceRoot, advisories);
  if (!missionsRoot) {
    throw new ScopeCliError({
      fact: `project.yaml missions.root in ${workspaceRoot} resolves outside the workspace.`,
      consequence: "Mission not created.",
      action: "Set missions.root to a relative path inside the workspace.",
    });
  }
  if (fs.existsSync(missionsRoot) && !fs.statSync(missionsRoot).isDirectory()) {
    throw new ScopeCliError({
      fact: `Mission root is not a directory: ${missionsRoot}.`,
      consequence: "Mission not created.",
      action: "Move the conflicting path and retry mission creation.",
    });
  }
  return missionsRoot;
}

function buildMissionCreateCommand(): Command {
  return new Command("create")
    .description("Create a new mission with SPEC.md and mission.yaml (mints a stable dot-ID into frontmatter)")
    .argument("<name>", "Mission folder name (e.g., release-0.4.0, backlog-foo)")
    .option("--template <kind>", `Template: ${MISSION_TEMPLATE_KINDS.join(" | ")} (auto when name matches release-X.Y.Z)`, "")
    .option("--id <dot-id>", "Explicit dot-ID. Overrides name-pattern inference.")
    .option("--title <text>", "Display title (defaults to titlecased name)")
    .option("--intent <text>", "Authored intent stored in SPEC.md frontmatter (defaults to title)")
    .option("--depends-on <dot-id...>", "Advisory build-order dependencies on sibling mission dot-IDs")
    .option("--parent <dot-id>", "Mission or slice this mission breaks down")
    .option("--no-notes", "Skip NOTES.md scaffolding")
    .option("--no-mission-notes", "Deprecated alias for --no-notes")
    .option("--json", "Machine-readable output")
    .action(async (rawName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const name = rawName.trim();
        if (!name || /[\\/\s]/.test(name)) {
          throw new ScopeCliError({
            fact: `Invalid mission name "${rawName}".`,
            consequence: "Mission not created.",
            action: "Pick a name with no whitespace or path separators.",
          });
        }
        const rootAdvisories: string[] = [];
        const missionsRoot = resolveMissionCreateRoot(getOpts(command).workspace, rootAdvisories);
        const absPath = path.join(missionsRoot, name);
        if (fs.existsSync(absPath)) {
          throw new ScopeCliError({
            fact: `Mission folder ${absPath} already exists.`,
            consequence: "Refusing to overwrite.",
            action: "Pick a different name, or use `rig scope mission show <name>` to inspect the existing mission.",
          });
        }
        // Resolve template kind: explicit > release-pattern auto > placeholder.
        const isReleaseName = /^release-\d+\.\d+(?:\.\d+)?$/.test(name);
        let templateKind: MissionTemplateKind = opts.template as MissionTemplateKind;
        if (!templateKind) templateKind = isReleaseName ? "release" : "placeholder";
        if (!MISSION_TEMPLATE_KINDS.includes(templateKind)) {
          throw new ScopeCliError({
            fact: `Unknown --template kind "${templateKind}".`,
            consequence: "Mission not created.",
            action: `Pick one of: ${MISSION_TEMPLATE_KINDS.join(", ")}.`,
          });
        }
        // Mint the dot-ID.
        let id: string;
        if (opts.id) {
          // Tier-aware validation per guard BC verdict (BLOCK 1).
          // A mission ID has 2-3 numeric segments after the prefix
          // (release X.Y or X.Y.Z; escape-band 99.x.y). Reject
          // slice-shaped IDs (4 segments) so the parent identity stays
          // unambiguous.
          if (!isMissionDotId(opts.id)) {
            throw new ScopeCliError({
              fact: `Supplied --id "${opts.id}" is not a mission-tier dot-ID.`,
              consequence: "Mission not created. A mission ID has the shape <PFX>.<ver> (2-3 numeric segments), not a slice shape <PFX>.<ver>.<n>.",
              action: "Use a mission-shaped dot-ID like OPR.0.3.2 (release) or OPR.99.0.1 (escape band). For slice IDs, scope automatically mints them when you create a slice.",
            });
          }
          id = opts.id;
        } else {
          // The project's own prefix (project.yaml scope.idPrefix; OPR unless declared).
          const idPrefix = projectIdPrefix(missionsRoot, rootAdvisories);
          if (isReleaseName) {
            id = inferMissionDotId(name, null, idPrefix);
          } else {
            const peers = listMissions(missionsRoot);
            const ordinal = nextEscapeBandOrdinal(peers.map((p) => p.id), idPrefix);
            id = inferMissionDotId(name, ordinal, idPrefix);
          }
        }
        // A project nested in another: an id the enclosing project's missions already use is named, not refused. It's
        // advisory, so a check that can't read the enclosing project says so, and the create goes on as before.
        try {
          const enclosing = enclosingMissionsRoot(missionsRoot);
          if (enclosing) {
            for (const node of readParentScope(enclosing).filter((node) => node.id === id)) {
              rootAdvisories.push(`Mission ID ${id} is already used by ${node.path} in the enclosing project's missions (${enclosing}). Edit this mission's id in both its SPEC.md (id:) and its mission.yaml (metadata.id) before creating its slices, since their ids inherit it. For later missions, set scope.idPrefix (2-3 uppercase letters, such as OPS) in this project's project.yaml, or pass --id.`);
            }
          }
        } catch (error) {
          rootAdvisories.push(`The enclosing project's mission IDs couldn't be checked for ${id}: ${(error as Error).message}`);
        }
        // Another catalogued project's mission of the same name is named, not refused: it may be the one meant.
        const elsewhere = missionsNamedElsewhere(missionsRoot, name);
        for (const project of elsewhere.found) {
          rootAdvisories.push(`Catalogued project ${project.id} already has a mission named ${name} (${project.missionPath}). If that is the one you meant, work in it with ${showMissionIn(project, name)} and remove this new one.`);
        }
        if (elsewhere.problem) {
          rootAdvisories.push(`Other catalogued projects couldn't be checked for a mission named ${name}: the project catalog (${elsewhere.catalogPath}) could not be read: ${elsewhere.problem}`);
        }
        // A project that couldn't be checked may have one too: a create here isn't a check that the name is unique.
        if (elsewhere.unchecked.length > 0) rootAdvisories.push(uncheckedProjectsSentence(elsewhere.unchecked));
        // Resolve titles + render templates before any filesystem side
        // effects. A stale current or legacy notes-template override must
        // fail before mkdir, or it leaks a half-created mission directory.
        const title = opts.title ?? titleFromSlug(name.replace(/^release-/, ""));
        const intent = opts.intent ?? title;
        const dependsOn = Array.isArray(opts.dependsOn) ? [...new Set(opts.dependsOn as string[])] : [];
        const parentWarnings: string[] = [];
        if (opts.parent !== undefined) {
          const nodes = readParentScope(missionsRoot, { onInvalid: (message) => parentWarnings.push(message) });
          for (const node of nodes.filter((node) => node.id === id)) parentWarnings.push(`Mission ID ${id} is already in use at ${node.path}.`);
          validateMissionParent(nodes, id, opts.parent, (message) => parentWarnings.push(message));
        }
        const project = id.split(".")[0];
        for (const dependency of dependsOn) {
          if (dependency === id) {
            throw new ScopeCliError({
              fact: `Mission ${id} cannot depend on itself.`,
              consequence: "Mission not created.",
              action: "Use a different sibling mission ID, or omit --depends-on.",
            });
          }
          if (!isMissionDotId(dependency) || dependency.split(".")[0] !== project) {
            throw new ScopeCliError({
              fact: `Dependency "${dependency}" is not a sibling mission dot-ID in project ${project}.`,
              consequence: "Mission not created.",
              action: `Use a mission ID shaped like ${project}.<version>, or omit --depends-on.`,
            });
          }
        }
        const releaseVersion = isReleaseName ? name.replace(/^release-/, "") : "";
        const readmeBody = renderMissionTemplate(templateKind, {
          id,
          slug: name,
          mission: name,
          title,
          created_date: todayDateISO(),
          release_version: releaseVersion,
          intent,
          depends_on: dependsOn,
        });
        let notesRendered: ReturnType<typeof renderNotesTemplate> | null = null;
        if (opts.notes !== false && opts.missionNotes !== false) {
          notesRendered = renderNotesTemplate({
            mission_id: id,
            mission_name: title,
            created_date: todayDateISO(),
          });
        }
        const progressBody = renderMissionProgressTemplate(title);
        const capabilityDeltaBody = isReleaseName
          ? renderCapabilityDeltaTemplate({
              id,
              slug: name,
              mission: name,
              title,
              created_date: todayDateISO(),
              release_version: releaseVersion,
              intent,
              depends_on: dependsOn,
            })
          : null;
        // All renders succeeded — safe to touch the filesystem.
        fs.mkdirSync(absPath, { recursive: true });
        fs.mkdirSync(path.join(absPath, "slices"), { recursive: true });
        // New scaffolds author SPEC.md; existing README-backed nodes are never rewritten.
        const readmePath = path.join(absPath, "SPEC.md");
        fs.writeFileSync(readmePath, readmeBody, "utf8");
        let manifestBody = missionManifest(name, id);
        if (opts.parent !== undefined) {
          const manifest = YAML.parseDocument(manifestBody);
          manifest.setIn(["metadata", "parent"], opts.parent);
          manifestBody = manifest.toString();
        }
        fs.writeFileSync(path.join(absPath, "mission.yaml"), manifestBody, "utf8");
        const progressPath = path.join(absPath, "PROGRESS.md");
        fs.writeFileSync(progressPath, progressBody, "utf8");
        const capabilityDeltaPath = capabilityDeltaBody
          ? path.join(absPath, `CAPABILITY-DELTA-v${releaseVersion}.md`)
          : null;
        if (capabilityDeltaPath && capabilityDeltaBody) {
          fs.writeFileSync(capabilityDeltaPath, capabilityDeltaBody, "utf8");
        }
        let notesPath: string | null = null;
        if (notesRendered) {
          notesPath = path.join(absPath, "NOTES.md");
          fs.writeFileSync(notesPath, notesRendered.rendered, "utf8");
        }
        const humanLines = [
          `Created mission ${name}`,
          `  id: ${id}`,
          `  template: ${templateKind}`,
          `  path: ${absPath}`,
        ];
        if (notesPath) {
          humanLines.push(`  notes: ${notesPath} (template: ${notesRendered?.resolvedFrom})`);
        }
        if (capabilityDeltaPath) humanLines.push(`  capability delta: ${capabilityDeltaPath}`);
        const advisories = [
          ...rootAdvisories,
          ...parentWarnings,
          ...(notesRendered?.resolvedFrom === "legacy-env"
            ? ["OPENRIG_MISSION_NOTES_TEMPLATE_PATH is deprecated; use OPENRIG_NOTES_TEMPLATE_PATH"]
            : []),
        ];
        for (const advisory of advisories) humanLines.push(`  advisory: ${advisory}`);
        emit(out, {
          ok: true,
          mission: {
            name,
            id,
            template: templateKind,
            path: absPath,
            readmePath,
            notesPath,
            capabilityDeltaPath,
            notesResolvedFrom: notesRendered?.resolvedFrom ?? null,
            advisories,
          },
        }, json, humanLines);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionParentCommand(): Command {
  return new Command("parent")
    .description("Set or clear the mission or slice this mission breaks down")
    .argument("<mission>", "Mission name or path")
    .argument("[parent]", "Parent mission or slice dot-ID")
    .option("--clear", "Remove the parent link")
    .option("--json", "Machine-readable output")
    .action(async (name: string, parent: string | undefined, opts, command) => {
      const out = makeStdout(), json = Boolean(opts.json);
      try {
        if (Boolean(parent) === Boolean(opts.clear)) throw new ScopeCliError({ fact: "Choose a parent ID or --clear.", consequence: "No parent was changed.", action: "Pass exactly one parent ID or --clear." });
        const root = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(name), strictOverride: true });
        const mission = findMission(root, name);
        const realRoot = fs.realpathSync(root);
        const realMission = fs.realpathSync(mission.absPath);
        if (path.dirname(realMission) !== realRoot) throw new ScopeCliError({ fact: `Mission ${name} is outside the selected missions root.`, consequence: "No parent was changed.", action: "Select a mission inside the selected workspace." });
        const writeTarget = fs.existsSync(path.join(mission.absPath, "mission.yaml")) ? path.join(mission.absPath, "mission.yaml") : mission.readmePath!;
        if (path.dirname(fs.realpathSync(writeTarget)) !== realMission) throw new ScopeCliError({ fact: `Mission file for ${name} is outside its directory.`, consequence: "No parent was changed.", action: "Use a mission whose authored files are inside its directory." });
        const warnings: string[] = [];
        if (parent) {
          const nodes = readParentScope(root, { onInvalid: (message) => warnings.push(message) });
          validateMissionParent(nodes, mission.id ?? "", parent, (message) => warnings.push(message));
        }
        const manifestPath = path.join(mission.absPath, "mission.yaml");
        if (fs.existsSync(manifestPath)) {
          const doc = YAML.parseDocument(fs.readFileSync(manifestPath, "utf8"));
          if (doc.errors.length) throw doc.errors[0];
          if (parent) doc.setIn(["metadata", "parent"], parent);
          else doc.deleteIn(["metadata", "parent"]);
          fs.writeFileSync(manifestPath, doc.toString(), "utf8");
        } else if (parent) {
          updateFrontmatter(mission.readmePath!, { parent });
        } else {
          const original = fs.readFileSync(mission.readmePath!, "utf8");
          const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?=\r?\n|$)/.exec(original);
          if (match) {
            const doc = YAML.parseDocument(match[1]!);
            if (doc.errors.length) updateFrontmatter(mission.readmePath!, { parent: null });
            else {
              doc.delete("parent");
              fs.writeFileSync(mission.readmePath!, `---\n${doc.toString()}---${original.slice(match[0].length)}`, "utf8");
            }
          }
        }
        emit(out, { ok: true, mission: mission.name, parent: parent ?? null, warnings }, json, [`Mission ${mission.name} parent: ${parent ?? "(none)"}`, ...warnings.map((message) => `Warning: ${message}`)]);
      } catch (err) { fail(err, json, out); }
    });
}

function buildMissionGraphCommand(): Command {
  return new Command("graph")
    .description("Show advisory sibling build-order edges and the current ready set")
    .argument("<mission>", "Mission name")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const graph = buildMissionDependencyGraph(findMission(missionsRoot, missionName));
        emit(out, { ok: true, graph }, json, [
          `Ready: ${graph.ready.join(", ") || "(none)"}`,
          ...graph.waiting.map((row) => `Waiting: ${row.id} on ${row.on.join(", ")}`),
          ...graph.advisories.map((row) => `Advisory: ${row.id}${row.dependency ? ` -> ${row.dependency}` : ""}: ${row.message}`),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildResolveNotesCommand(): Command {
  return new Command("resolve-notes")
    .description("Resolve the readable mission notes file for an absolute work-node directory")
    .argument("<absolute-work-node-dir>", "Absolute mission or slice directory")
    .option("--json", "Machine-readable JSON output")
    .action((workNodeDir: string, opts) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        if (!path.isAbsolute(workNodeDir)) {
          throw new ScopeCliError({
            fact: `Work-node directory must be absolute: ${workNodeDir}`,
            consequence: "Mission notes cannot be resolved from an ambiguous location.",
            action: "Pass the absolute mission or slice directory.",
          });
        }
        const resolution = resolveNotesFile(workNodeDir);
        emit(out, { ok: true, resolution }, json, [
          resolution
            ? `${resolution.name}: ${resolution.path}`
            : `No readable mission notes at ${workNodeDir}`,
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// Audit (B2 — read-only scope audit)
// ---------------------------------------------------------------------

function buildAuditCommand(): Command {
  return new Command("audit")
    .description("Read-only scope audit: flag scope structure findings and show the advisory dependency graph. It doesn't read proof readiness: use rig proof show")
    .requiredOption("--mission <name>", "Mission to audit")
    .option("--json", "Machine-readable JSON output")
    .action(async (opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace,
          quietOtherProjects: typeof opts.mission === "string" && path.isAbsolute(opts.mission) });
        const { classifyScopeItem, SLICE_DIRECTORY_NAME } = await import("../lib/scope/scope-audit.js");
        const missionName = opts.mission as string;

        const missionDir = path.join(missionsRoot, missionName);
        if (!fs.existsSync(missionDir)) {
          throw missionNotFoundError(missionsRoot, missionName, { fact: `Mission "${missionName}" not found at ${missionDir}.`, consequence: "Cannot audit.", action: "Check the mission name." });
        }

        const missionReadme = resolveNodeFile(missionDir) ?? path.join(missionDir, "SPEC.md");
        const missionProgress = path.join(missionDir, "PROGRESS.md");
        const missionNotesResolution = resolveNotesFile(missionDir);
        const missionNotesPath = missionNotesResolution?.path
          ?? path.join(missionDir, NOTES_FILE_PRECEDENCE[0]);
        const missionReadmeExists = fs.existsSync(missionReadme);
        const missionProgressExists = fs.existsSync(missionProgress);
        const auditMission: MissionInfo = missionReadmeExists
          ? findMission(missionsRoot, missionName)
          : {
              name: missionName,
              absPath: missionDir,
              readmePath: null,
              frontmatter: {},
              id: null,
              activeSliceCount: 0,
              shippedSliceCount: 0,
              closedSliceCount: 0,
            };
        const graph = buildMissionDependencyGraph(auditMission);

        let missionResult: ReturnType<typeof classifyScopeItem>;
        if (!missionReadmeExists && missionProgressExists) {
          missionResult = {
            railStatus: "malformed",
            findings: [{
              kind: "orphan_progress",
              severity: "high",
              path: missionDir,
              message: `PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)`,
              remediation: `Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md`,
            }],
            frontmatterError: null,
          };
        } else {
          const missionFm = missionReadmeExists
            ? extractFrontmatterRaw(fs.readFileSync(missionReadme, "utf-8"))
            : null;
          missionResult = classifyScopeItem({
            id: null,
            path: missionDir,
            readmeFrontmatterRaw: missionFm,
            progressFileExists: missionProgressExists,
            readmeOnlyMarker: false,
            isActiveRelease: true,
            level: "mission",
            missionNotesResolution,
            missionNotesPath,
          });
        }

        const missionShadow = shadowedNodeFileFinding(missionDir, "mission");
        if (missionShadow) missionResult.findings.push(missionShadow);
        missionResult.findings.push(...capabilityDeltaExpiryFindings(missionDir));
        missionResult.findings.push(...sharedSliceIdFindings(missionDir));

        const slicesDir = path.join(missionDir, "slices");
        const dogfoodEvidenceRoot = defaultDogfoodEvidenceRoot(missionsRoot);
        const sliceResults: Array<{
          name: string;
          result: ReturnType<typeof classifyScopeItem>;
          attestations?: AttestationLineage;
        }> = [];

        if (fs.existsSync(slicesDir)) {
          for (const entry of fs.readdirSync(slicesDir)) {
            const sliceDir = path.join(slicesDir, entry);
            if (!fs.statSync(sliceDir).isDirectory()) continue;
            const sliceReadme = resolveNodeFile(sliceDir) ?? path.join(sliceDir, "SPEC.md");
            const sliceProgress = path.join(sliceDir, "PROGRESS.md");
            const proofFile = path.join(sliceDir, "PROOF.md");
            const proofDir = path.join(sliceDir, "proof");

            if (!fs.existsSync(sliceReadme)) {
              if (fs.existsSync(sliceProgress)) {
                sliceResults.push({
                  name: entry,
                  result: {
                    railStatus: "malformed" as const,
                    findings: [{
                      kind: "orphan_progress" as const,
                      severity: "high" as const,
                      path: sliceDir,
                      message: `PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)`,
                      remediation: `Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md`,
                    }],
                    frontmatterError: null,
                  },
                });
              } else {
                const noReadmeResult = classifyScopeItem({
                  id: null,
                  path: sliceDir,
                  readmeFrontmatterRaw: null,
                  progressFileExists: false,
                  readmeOnlyMarker: false,
                  isActiveRelease: true,
                  level: "slice",
                });
                sliceResults.push({ name: entry, result: noReadmeResult });
              }
              continue;
            }

            const sliceReadmeContent = fs.readFileSync(sliceReadme, "utf-8");
            const sliceFm = extractFrontmatterRaw(sliceReadmeContent);
            const readmeOnlyMarker = sliceFm !== null && /^progress_rail\s*:\s*readme-only/m.test(sliceFm);

            const sliceResult = classifyScopeItem({
              id: null,
              path: sliceDir,
              readmeFrontmatterRaw: sliceFm,
              progressFileExists: fs.existsSync(sliceProgress),
              readmeOnlyMarker,
              isActiveRelease: true,
              level: "slice",
              proofFileExists: fs.existsSync(proofFile),
              proofFilePath: proofFile,
              proofDirExists: fs.existsSync(proofDir),
              proofDirPath: proofDir,
              proofDirHasEntries: directoryHasEntries(proofDir),
              hasProofPacket: hasProofPacketForSlice(dogfoodEvidenceRoot, entry),
              // OPR.0.4.4.19 FR-10 backstop inputs.
              proofArtifacts: listProofArtifactsForAudit(proofDir),
              implementationPrdExists: fs.existsSync(path.join(sliceDir, "IMPLEMENTATION-PRD.md")),
              // OPR.0.4.4.23 convention-section advisory inputs.
              nodeFileName: path.basename(sliceReadme) as "SPEC.md" | "README.md",
              readmeContent: sliceReadmeContent,
              implementationPrdContent: fs.existsSync(path.join(sliceDir, "IMPLEMENTATION-PRD.md"))
                ? fs.readFileSync(path.join(sliceDir, "IMPLEMENTATION-PRD.md"), "utf-8")
                : null,
            });

            if (!SLICE_DIRECTORY_NAME.test(entry)) {
              sliceResult.findings.push({
                kind: "id_convention_violation",
                severity: "high",
                path: sliceDir,
                message: `Directory "${entry}" does not match the NN-slug slice naming convention (e.g. 01-my-slice)`,
                remediation: `Rename to NN-slug format or move out of slices/`,
              });
            }

            sliceResults.push({ name: entry, result: sliceResult, attestations: attestationLineage(sliceFm) });
          }
        }

        for (const sr of sliceResults) {
          const shadow = shadowedNodeFileFinding(path.join(slicesDir, sr.name), "slice");
          if (shadow) sr.result.findings.push(shadow);
          const shared = sharedSliceNameFinding(missionsRoot, missionName, sr.name);
          if (shared) sr.result.findings.push(shared);
        }

        const allFindings = [
          ...missionResult.findings.map((f) => ({ ...f, scope: "mission" as const, scopeName: missionName })),
          ...sliceResults.flatMap((s) => s.result.findings.map((f) => ({ ...f, scope: "slice" as const, scopeName: s.name }))),
        ];
        const parentFindings: string[] = [];
        const parentNodes = readParentScope(missionsRoot, { onInvalid: (message) => parentFindings.push(message) });
        const audited = parentNodes.find((node) => node.kind === "mission" && node.path === missionDir);
        if (audited?.parent) {
          try { validateMissionParent(parentNodes, audited.id ?? "", audited.parent, (message) => parentFindings.push(message)); }
          catch (error) { parentFindings.push((error as Error).message); }
        }
        if (audited) {
          const children = parentNodes.filter((node) => node.kind === "mission" && node.parent && (node.parent === audited.id || parentNodes.some((target) => target.kind === "slice" && target.missionId === audited.id && target.id === node.parent)));
          for (const child of children) {
            const target = parentNodes.filter((node) => node.id === child.parent);
            if (target.length !== 1) parentFindings.push(`Child ${child.id} has an ambiguous parent ${child.parent}.`);
            else if (target[0]!.kind === "slice" && /^(done|closed|shipped)(?:$|-)/.test(target[0]!.status ?? "") && ["active", "in-progress", "wip", "blocked"].includes(child.status ?? "")) parentFindings.push(`Child ${child.id} is active while parent slice ${child.parent} is complete.`);
          }
        }
        const hardFindings = allFindings.filter((f) => f.severity === "high");

        if (json) {
          out.write(JSON.stringify({
            ok: hardFindings.length === 0,
            mission: { name: missionName, railStatus: missionResult.railStatus, frontmatterError: missionResult.frontmatterError, findings: missionResult.findings },
            slices: sliceResults.map((s) => ({
              name: s.name,
              railStatus: s.result.railStatus,
              frontmatterError: s.result.frontmatterError,
              findings: s.result.findings,
              // OPR.0.5.0.18 — amendment lineage (present only when re-stamped).
              ...(s.attestations ? { attestations: s.attestations } : {}),
            })),
            graph, parentFindings,
            totalFindings: allFindings.length + parentFindings.length,
          }, null, 2));
          out.write("\n");
          if (hardFindings.length > 0) process.exitCode = 1;
          return;
        }

        out.write(`Scope audit: ${missionName}\n`);
        out.write(`Mission rail: ${missionResult.railStatus}\n`);
        out.write(`Slices: ${sliceResults.length} total\n`);
        out.write(`Ready: ${graph.ready.join(", ") || "(none)"}\n`);
        for (const row of graph.waiting) out.write(`Waiting: ${row.id} on ${row.on.join(", ")}\n`);
        for (const row of graph.advisories) {
          out.write(`Advisory: ${row.id}${row.dependency ? ` -> ${row.dependency}` : ""}: ${row.message}\n`);
        }
        out.write("\n");

        // OPR.0.5.0.18 — amendment lineage: a re-stamped slice shows the
        // CURRENT attestation + prior-count (the append-only audit rows
        // reconstruct the full history; this is the at-a-glance surface).
        const amended = sliceResults.filter((s) => s.attestations);
        if (amended.length > 0) {
          out.write("AMENDMENT LINEAGE:\n");
          for (const s of amended) {
            for (const [scope, att] of Object.entries(s.attestations!)) {
              out.write(`  ${s.name} [${scope}]: current ${att.by} at ${att.at} — ${att.priors} prior attestation(s) in the audit log\n`);
            }
          }
          out.write("\n");
        }

        for (const finding of parentFindings) out.write(`PARENT LINK: ${finding}\n`);
        if (allFindings.length > 0) {
          out.write("FINDINGS:\n");
          for (const f of allFindings) {
            out.write(`  [${f.severity}] [${f.kind}] ${f.scope}/${f.scopeName}\n`);
            out.write(`    ${f.message}\n`);
            out.write(`    fix: ${f.remediation}\n`);
          }
          if (hardFindings.length > 0) {
            out.write(`\nFAIL: ${allFindings.length} finding(s)\n`);
            process.exitCode = 1;
          } else {
            out.write(`\nWARN: ${allFindings.length} advisory finding(s)\n`);
          }
        } else if (!parentFindings.length) {
          out.write("PASS: all scope items have valid rails\n");
        }
      } catch (err) {
        if (err instanceof ScopeCliError) { fail(err, json, out); }
        throw err;
      }
    });
}

function extractFrontmatterRaw(content: string): string | null {
  if (!content.startsWith("---")) return null;
  const match = /^---\s*\n([\s\S]*?)\n---/.exec(content);
  return match ? match[1]! : null;
}

function directoryHasEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some((entry) => !entry.startsWith("."));
  } catch {
    return false;
  }
}

function defaultDogfoodEvidenceRoot(missionsRoot: string): string {
  return path.join(path.dirname(missionsRoot), "dogfood-evidence");
}

// OPR.0.4.4.19 FR-10 (C1 backstop input) — list the slice's proof/ markdown
// artifacts with raw frontmatter. Media files are exempt by construction.
// Undefined when the dir is absent/unreadable so the classifier stays inert.
function listProofArtifactsForAudit(proofDir: string): Array<{ path: string; frontmatterRaw: string | null }> | undefined {
  if (!fs.existsSync(proofDir)) return undefined;
  try {
    return fs.readdirSync(proofDir)
      .filter((f) => f.toLowerCase().endsWith(".md"))
      .map((f) => {
        const artifactPath = path.join(proofDir, f);
        return { path: artifactPath, frontmatterRaw: extractFrontmatterRaw(fs.readFileSync(artifactPath, "utf-8")) };
      });
  } catch {
    return undefined;
  }
}

function hasProofPacketForSlice(dogfoodEvidenceRoot: string, sliceName: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dogfoodEvidenceRoot, { withFileTypes: true });
  } catch {
    return false;
  }

  const sliceTokens = sliceName.split("-").filter((token) => token.length > 0 && !/^v\d+$/.test(token));
  return entries.some((entry) => {
    if (!entry.isDirectory()) return false;
    const dirTokenSet = new Set(entry.name.split(/[-._]/).filter((token) => token.length > 0));
    return sliceTokens.every((token) => dirTokenSet.has(token));
  });
}

// ---------------------------------------------------------------------
// rig scope <tier> progress  (OPR.0.4.0.33 FR-3 — deterministic update)
// ---------------------------------------------------------------------

/** Resolve which file a progress update edits for a scope dir: the
 *  PROGRESS.md when present, else the README's rail for a readme-only
 *  scope, else an error directing to create/repair (the verb UPDATES an
 *  existing surface; it does not scaffold). */
function resolveProgressTarget(scopeDir: string, level: "mission" | "slice"): {
  targetPath: string;
  kind: "progress" | "readme-only";
} {
  const progressPath = path.join(scopeDir, "PROGRESS.md");
  if (fs.existsSync(progressPath)) return { targetPath: progressPath, kind: "progress" };
  const readmePath = resolveNodeFile(scopeDir);
  if (readmePath) {
    const fm = readFrontmatter(readmePath);
    if (String(fm.progress_rail ?? "") === "readme-only") {
      return { targetPath: readmePath, kind: "readme-only" };
    }
  }
  throw new ScopeCliError({
    fact: `${level} at ${scopeDir} has no progress surface (no PROGRESS.md and no readme-only rail).`,
    consequence: "The progress verb updates an existing surface; it does not scaffold.",
    action: `Backfill it with: rig scope ${level} repair <target> (creates PROGRESS.md), or rig scope ${level} create.`,
  });
}

/** Shared body for slice/mission progress: validate the mutually
 *  exclusive --add/--set modes, edit the resolved surface, write only
 *  on change. */
function runProgressUpdate(
  scopeDir: string,
  level: "mission" | "slice",
  scopeName: string,
  opts: { add?: string; set?: string; currentState?: string; section?: string; status?: string },
  out: Stdout,
  json: boolean,
): void {
  const hasAdd = typeof opts.add === "string";
  const hasSet = typeof opts.set === "string";
  const hasCurrentState = typeof opts.currentState === "string";
  if (Number(hasAdd) + Number(hasSet) + Number(hasCurrentState) !== 1) {
    throw new ScopeCliError({
      fact: "Choose exactly one progress operation.",
      consequence: "No progress update was made.",
      action: 'Pass exactly one of --add, --set, or --current-state.',
    });
  }
  const status = parseStatus(opts.status ?? "active");
  const { targetPath, kind } = resolveProgressTarget(scopeDir, level);
  const before = fs.readFileSync(targetPath, "utf8");

  let result: { content: string; changed: boolean };
  let operation: "add" | "set" | "current-state";
  if (hasCurrentState) {
    operation = "current-state";
    result = setCurrentState(before, opts.currentState!);
    if (result.changed) {
      const hasOpening = /^---[ \t]*\r?\n/.test(before);
      const emptyHeader = /^---[ \t]*(\r?\n)---[ \t]*(?=\r?\n|$)/.test(before);
      const hasClosing = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/.test(before);
      if (hasOpening && !hasClosing && !emptyHeader) console.warn(`[warn] ${targetPath}: frontmatter is unterminated; Current state was updated without a timestamp.`);
      else {
        if (emptyHeader) result.content = result.content.replace(/^(---[ \t]*)(\r?\n)(---[ \t]*)(?=\r?\n|$)/, "$1$2$2$3");
        result.content = editFrontmatter(result.content, { current_state_updated: new Date().toISOString() }, targetPath);
      }
    }
  } else if (hasAdd) {
    operation = "add";
    result = addProgressRow(before, {
      section: opts.section ?? DEFAULT_PROGRESS_SECTION,
      text: opts.add!,
      status,
    });
  } else {
    operation = "set";
    result = setProgressRow(before, { text: opts.set!, status });
  }

  if (result.changed) fs.writeFileSync(targetPath, result.content, "utf8");

  emit(out, {
    ok: true,
    progress: {
      scope: level,
      name: scopeName,
      target: targetPath,
      kind,
      operation,
      status,
      changed: result.changed,
    },
  }, json, [
    `${result.changed ? "Updated" : "No change"} ${level} ${scopeName} progress (${operation})`,
    `  target: ${targetPath}`,
    `  status: ${status}`,
  ]);
}

function buildSliceProgressCommand(): Command {
  return new Command("progress")
    .description("Update a slice's progress rail deterministically (append a row, or set a row's status)")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--add <text>", "Append a checkbox row with this text")
    .option("--set <text>", "Set the status of the row whose trimmed text exactly matches")
    .option("--current-state <text>", "Replace the Current state section and timestamp it")
    .option("--section <heading>", `Section heading for --add (default: ${DEFAULT_PROGRESS_SECTION})`)
    .option("--status <status>", `Row status: ${PROGRESS_STATUSES.join(" | ")}`, "active")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        runProgressUpdate(slice.absPath, "slice", slice.name, opts, out, json);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionProgressCommand(): Command {
  return new Command("progress")
    .description("Update a mission's progress rail deterministically (append a row, or set a row's status)")
    .argument("<mission>", "Mission name")
    .option("--add <text>", "Append a checkbox row with this text")
    .option("--set <text>", "Set the status of the row whose trimmed text exactly matches")
    .option("--current-state <text>", "Replace the Current state section and timestamp it")
    .option("--section <heading>", `Section heading for --add (default: ${DEFAULT_PROGRESS_SECTION})`)
    .option("--status <status>", `Row status: ${PROGRESS_STATUSES.join(" | ")}`, "active")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const mission = findMission(missionsRoot, missionName);
        runProgressUpdate(mission.absPath, "mission", mission.name, opts, out, json);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// rig scope <tier> repair  (OPR.0.4.0.33 FR-6 — idempotent backfill)
// ---------------------------------------------------------------------

interface BackfillResult {
  scope: "mission" | "slice";
  name: string;
  created: boolean;
  reason: string;
  path: string | null;
}

/** Mirror the create-time title derivation so a backfilled PROGRESS.md
 *  is byte-identical to what create would have written. */
function backfillTitle(level: "mission" | "slice", scopeDir: string): string {
  const base = path.basename(scopeDir);
  return level === "mission"
    ? titleFromSlug(base.replace(/^release-/, ""))
    : titleFromSlug(base.replace(/^\d+-/, ""));
}

/** Create a missing PROGRESS.md for a single scope dir. Idempotent
 *  (skips when one exists) and non-clobbering (skips an intentional
 *  readme-only scope, and skips README-less dirs that are not declared
 *  scopes). */
function backfillScopeProgress(scopeDir: string, level: "mission" | "slice"): BackfillResult {
  const name = path.basename(scopeDir);
  const readmePath = resolveNodeFile(scopeDir);
  if (!readmePath) {
    return { scope: level, name, created: false, reason: "no-readme (not a declared scope)", path: null };
  }
  const progressPath = path.join(scopeDir, "PROGRESS.md");
  if (fs.existsSync(progressPath)) {
    return { scope: level, name, created: false, reason: "already-present", path: progressPath };
  }
  const fm = readFrontmatter(readmePath);
  if (String(fm.progress_rail ?? "") === "readme-only") {
    return { scope: level, name, created: false, reason: "readme-only (intentional opt-out)", path: null };
  }
  const title = backfillTitle(level, scopeDir);
  const body = level === "mission"
    ? renderMissionProgressTemplate(title)
    : renderSliceProgressTemplate(title);
  fs.writeFileSync(progressPath, body, "utf8");
  return { scope: level, name, created: true, reason: "backfilled", path: progressPath };
}

// ---------------------------------------------------------------------
// OPR.0.4.1.6 — stage + verified verbs (deterministic §2 maturity edits)
// ---------------------------------------------------------------------

/** Validate a stage against the §2 enum, rejecting invented values. */
function validateStage(raw: string): Stage {
  if (!STAGE_VALUES.includes(raw as Stage)) {
    throw new ScopeCliError({
      fact: `Invalid stage "${raw}".`,
      consequence: "Stage not changed.",
      action: `Use one of: ${STAGE_VALUES.join(" | ")}.`,
    });
  }
  return raw as Stage;
}

/** Surgically set `stage` (+ `superseded-by` when superseded) on a scope
 *  README, enforcing the §2 superseded-needs-successor rule. */
function applyStage(readmePath: string, stage: Stage, successor: unknown): void {
  const updates: Record<string, unknown> = { stage };
  if (stage === "superseded") {
    const id = typeof successor === "string" ? successor.trim() : "";
    if (!id) {
      throw new ScopeCliError({
        fact: "stage 'superseded' requires a successor.",
        consequence: "Stage not changed (a superseded scope must name what replaces it, per scope-and-versioning §2).",
        action: "Re-run with --successor <id>, e.g. --successor OPR.0.4.1.7.",
      });
    }
    updates["superseded-by"] = id;
  }
  updateFrontmatter(readmePath, updates);
}

/** `retired` is an exit, not a rung — warn (do not block). */
function warnRetired(stage: Stage): void {
  if (stage === "retired") {
    process.stderr.write("Warning: stage 'retired' means do-not-use (an exit, not a maturity rung).\n");
  }
}

/** Validate a --against provenance: mandatory, non-empty, non-whitespace
 *  (the §2 "no bare timestamp" rule). Returns the trimmed source. */
function validateAgainst(raw: unknown): string {
  const source = typeof raw === "string" ? raw.trim() : "";
  if (!source) {
    throw new ScopeCliError({
      fact: "--against provenance is empty or missing.",
      consequence: "verified not stamped — scope-and-versioning §2 forbids a bare timestamp without a named source.",
      action: 'Provide what it was verified against, e.g. --against "runtime (npm+tag+origin)".',
    });
  }
  return source;
}

function buildSliceStageCommand(): Command {
  return new Command("stage")
    .description(`Set a slice's epistemic stage (${STAGE_VALUES.join(" | ")}); superseded needs --successor`)
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .argument("<new-stage>", `New stage: ${STAGE_VALUES.join(" | ")}`)
    .option("--successor <id>", "Successor scope id — REQUIRED when new-stage is superseded")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, newStage: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const stage = validateStage(newStage);
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        if (!slice.readmePath) {
          throw new ScopeCliError({
            fact: `Slice ${slice.name} has no SPEC.md or legacy README.md.`,
            consequence: "Stage is a work-node frontmatter field; nothing to write.",
            action: "Create the slice with `rig scope slice create` before setting its stage.",
          });
        }
        applyStage(slice.readmePath, stage, opts.successor);
        warnRetired(stage);
        const supersededBy = stage === "superseded" ? String(opts.successor).trim() : undefined;
        emit(out, { ok: true, scope: { tier: "slice", mission: slice.missionName, name: slice.name, id: slice.id, stage, ...(supersededBy ? { supersededBy } : {}) } }, json, [
          `Set ${slice.missionName}/${slice.name} stage: ${stage}`,
          ...(supersededBy ? [`  superseded-by: ${supersededBy}`] : []),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionStageCommand(): Command {
  return new Command("stage")
    .description(`Set a mission's epistemic stage (${STAGE_VALUES.join(" | ")}); superseded needs --successor`)
    .argument("<mission>", "Mission name")
    .argument("<new-stage>", `New stage: ${STAGE_VALUES.join(" | ")}`)
    .option("--successor <id>", "Successor scope id — REQUIRED when new-stage is superseded")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, newStage: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const stage = validateStage(newStage);
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const mission = findMission(missionsRoot, missionName);
        if (!mission.readmePath) {
          throw new ScopeCliError({
            fact: `Mission ${mission.name} has no SPEC.md or legacy README.md.`,
            consequence: "Stage is a work-node frontmatter field; nothing to write.",
            action: "Create the mission with `rig scope mission create` before setting its stage.",
          });
        }
        applyStage(mission.readmePath, stage, opts.successor);
        warnRetired(stage);
        const supersededBy = stage === "superseded" ? String(opts.successor).trim() : undefined;
        emit(out, { ok: true, scope: { tier: "mission", name: mission.name, id: mission.id, stage, ...(supersededBy ? { supersededBy } : {}) } }, json, [
          `Set ${mission.name} stage: ${stage}`,
          ...(supersededBy ? [`  superseded-by: ${supersededBy}`] : []),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildSliceVerifiedCommand(): Command {
  return new Command("verified")
    .description("Stamp a slice's verified line: <today> against <source> (provenance mandatory; overwrites the prior line)")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .option("--against <source>", "What it was verified against — MANDATORY (no bare timestamps)")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const source = validateAgainst(opts.against);
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const slice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        if (!slice.readmePath) {
          throw new ScopeCliError({
            fact: `Slice ${slice.name} has no SPEC.md or legacy README.md.`,
            consequence: "verified is a work-node frontmatter field; nothing to write.",
            action: "Create the slice with `rig scope slice create` before stamping verified.",
          });
        }
        const verified = `${todayDateISO()} against ${source}`;
        updateFrontmatter(slice.readmePath, { verified });
        emit(out, { ok: true, scope: { tier: "slice", mission: slice.missionName, name: slice.name, id: slice.id, verified } }, json, [
          `Stamped ${slice.missionName}/${slice.name} verified: ${verified}`,
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionVerifiedCommand(): Command {
  return new Command("verified")
    .description("Stamp a mission's verified line: <today> against <source> (provenance mandatory; overwrites the prior line)")
    .argument("<mission>", "Mission name")
    .option("--against <source>", "What it was verified against — MANDATORY (no bare timestamps)")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const source = validateAgainst(opts.against);
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const mission = findMission(missionsRoot, missionName);
        if (!mission.readmePath) {
          throw new ScopeCliError({
            fact: `Mission ${mission.name} has no SPEC.md or legacy README.md.`,
            consequence: "verified is a work-node frontmatter field; nothing to write.",
            action: "Create the mission with `rig scope mission create` before stamping verified.",
          });
        }
        const verified = `${todayDateISO()} against ${source}`;
        updateFrontmatter(mission.readmePath, { verified });
        emit(out, { ok: true, scope: { tier: "mission", name: mission.name, id: mission.id, verified } }, json, [
          `Stamped ${mission.name} verified: ${verified}`,
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// OPR.0.4.1.6 FR-4 — frontmatter-conformance backfill (extends `repair`).
// `repair` historically backfilled a missing PROGRESS.md only; per the
// convention's "consolidate, do not invent" it now ALSO conforms the mandatory
// scope-and-versioning §1/§2 frontmatter (id / stage / verified) in the SAME
// idempotent verb, rather than adding a parallel `reconcile`.

interface FrontmatterConformResult {
  /** Minted+written id, or null if already present / unmintable. */
  idAdded: string | null;
  /** Added stage, or null if already present. */
  stageAdded: string | null;
  /** Added verified placeholder, or null if already present. */
  verifiedAdded: string | null;
  changed: boolean;
}

/** Map a legacy `status:` to a §4 migration stage. Default `wip` when absent
 *  or unmapped (the safe floor). */
function mapLegacyStatusToStage(status: unknown): string {
  const s = typeof status === "string" ? status.toLowerCase().trim() : "";
  if (s === "placeholder") return "wip";
  if (s === "draft" || s === "draft-for-comms") return "wip";
  if (s === "active" || s === "in-flight") return "established";
  if (s.startsWith("shipped") || s.startsWith("closed")) return "established";
  if (s === "ready-for-mission" || s === "ready-for-orch-dispatch") return "provisional";
  return "wip";
}

/** Preserve a malformed value before repair replaces it with the conformant
 *  representation. A pre-existing preservation key means a prior repair has
 *  already recorded a different original; refusing is the only lossless move. */
function preserveMalformedFrontmatterValue(
  frontmatter: Record<string, unknown>,
  updates: Record<string, unknown>,
  key: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(frontmatter, key)) return;
  const preservedKey = `repair-original-${key.replaceAll("_", "-")}`;
  if (Object.prototype.hasOwnProperty.call(frontmatter, preservedKey)) {
    throw new ScopeCliError({
      fact: `${key} is malformed and ${preservedKey} already exists.`,
      consequence: "Repair refused rather than overwrite either authored value.",
      action: `Resolve ${key} manually and retain ${preservedKey} as the prior-value record, then re-run repair.`,
    });
  }
  updates[preservedKey] = frontmatter[key];
}

/** Idempotently conform a scope README's mandatory frontmatter. Adds absent
 *  fields and replaces malformed ones only after preserving their values under
 *  repair-original-* keys. A valid id/stage/verified is never touched.
 *  `mintId` is called only when `id` is absent or malformed (it may persist a
 *  parent id per §1 lazy adoption). */
function conformReadmeFrontmatter(readmePath: string, mintId: () => string | null): FrontmatterConformResult {
  const fm = readFrontmatter(readmePath);
  const updates: Record<string, unknown> = {};

  let idAdded: string | null = null;
  const hasId = typeof fm.id === "string" && fm.id.trim().length > 0;
  if (!hasId) {
    preserveMalformedFrontmatterValue(fm, updates, "id");
    const minted = mintId();
    if (minted) { idAdded = minted; updates.id = minted; }
  }

  let stageAdded: string | null = null;
  const hasStage = typeof fm.stage === "string" && STAGE_VALUES.includes(fm.stage as Stage);
  if (!hasStage) {
    preserveMalformedFrontmatterValue(fm, updates, "stage");
    stageAdded = mapLegacyStatusToStage(fm.status);
    updates.stage = stageAdded;
  }

  let verifiedAdded: string | null = null;
  const hasVerified = typeof fm.verified === "string" && fm.verified.trim().length > 0;
  if (!hasVerified) {
    preserveMalformedFrontmatterValue(fm, updates, "verified");
    verifiedAdded = `${todayDateISO()} against backfill (rig scope repair)`;
    updates.verified = verifiedAdded;
  }

  const changed = Object.keys(updates).length > 0;
  if (changed) updateFrontmatter(readmePath, updates);
  return { idAdded, stageAdded, verifiedAdded, changed };
}

/** Mint a slice's id from its (persisted) parent mission id + NN — the §1
 *  lazy parent-ID adoption site. Null when the folder has no NN. */
function mintSliceIdClosure(slice: SliceInfo, missionsRoot: string): () => string | null {
  return () => {
    if (slice.nn == null) return null;
    const mission = findMission(missionsRoot, slice.missionName);
    const missionId = ensureMissionIdPersisted(mission, missionsRoot);
    return sliceIdFromMission(missionId, slice.nn);
  };
}

function conformLines(scope: string, r: FrontmatterConformResult): string[] {
  if (!r.changed) return [`  frontmatter: conformant (no change)`];
  const parts: string[] = [];
  if (r.idAdded) parts.push(`id=${r.idAdded}`);
  if (r.stageAdded) parts.push(`stage=${r.stageAdded}`);
  if (r.verifiedAdded) parts.push(`verified=${r.verifiedAdded}`);
  return [`  frontmatter conformed: ${parts.join(", ")}`];
}

function buildSliceRepairCommand(): Command {
  return new Command("repair")
    .description("Backfill a slice's missing PROGRESS.md + conform mandatory frontmatter (id/stage/verified); idempotent")
    .argument("<slice-path>", "Slice path (absolute, relative, or NN-slug)")
    .option("--mission <name>", "Hint mission when slice-path is just NN-slug")
    .option("--json", "Machine-readable output")
    .action(async (slicePath: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, targetPath: slicePath });
        const legacySlice = findSlice(missionsRoot, slicePath, opts.mission ?? null);
        const specPath = ensureCurrentSpec(legacySlice.absPath, legacySlice.readmePath, legacySlice.name);
        const slice = findSlice(missionsRoot, legacySlice.absPath, opts.mission ?? null);
        const result = backfillScopeProgress(slice.absPath, "slice");
        const frontmatter = specPath
          ? conformReadmeFrontmatter(specPath, mintSliceIdClosure(slice, missionsRoot))
          : { idAdded: null, stageAdded: null, verifiedAdded: null, changed: false };
        if (specPath) ensureConventionFrontmatter(specPath, slice.name);
        ensureSliceProofSurface(slice.absPath, readFrontmatter(specPath ?? "").id, slice.name);
        emit(out, { ok: true, result, frontmatter }, json, [
          `${result.created ? "Backfilled" : "Skipped"} ${slice.name}: ${result.reason}`,
          ...(result.path ? [`  path: ${result.path}`] : []),
          ...conformLines("slice", frontmatter),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

function buildMissionRepairCommand(): Command {
  return new Command("repair")
    .description("Backfill missing PROGRESS.md + conform mandatory frontmatter (id/stage/verified) for a mission and its slices; idempotent")
    .argument("<mission>", "Mission name")
    .option("--json", "Machine-readable output")
    .action(async (missionName: string, opts, command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        const missionsRoot = resolveMissionsRoot({ override: getOpts(command).workspace, quietOtherProjects: path.isAbsolute(missionName) });
        const legacyMission = findMission(missionsRoot, missionName);
        const missionSpec = ensureCurrentSpec(legacyMission.absPath, legacyMission.readmePath, legacyMission.name);
        const mission = findMission(missionsRoot, missionName);
        const results: BackfillResult[] = [];
        results.push(backfillScopeProgress(mission.absPath, "mission"));
        const slicesDir = path.join(mission.absPath, "slices");
        if (fs.existsSync(slicesDir)) {
          for (const entry of fs.readdirSync(slicesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory() || !/^\d+-/.test(entry.name)) continue;
            results.push(backfillScopeProgress(path.join(slicesDir, entry.name), "slice"));
          }
        }

        // FR-4: conform mandatory frontmatter — mission first (mints+persists
        // the mission id), then each slice (child ids derive from the now-
        // persisted parent id).
        const conformed: Array<{ scope: "mission" | "slice"; name: string; frontmatter: FrontmatterConformResult }> = [];
        if (missionSpec) {
          const fm = conformReadmeFrontmatter(missionSpec, () => ensureMissionId(mission, missionsRoot));
          ensureConventionFrontmatter(missionSpec, mission.name);
          conformed.push({ scope: "mission", name: mission.name, frontmatter: fm });
        }
        const freshMission = findMission(missionsRoot, mission.name);
        ensureMissionNotesSurface(freshMission.absPath, freshMission);
        for (const slice of listSlices(freshMission, "all")) {
          const specPath = ensureCurrentSpec(slice.absPath, slice.readmePath, slice.name);
          if (!specPath) continue;
          const fm = conformReadmeFrontmatter(specPath, mintSliceIdClosure(slice, missionsRoot));
          ensureConventionFrontmatter(specPath, slice.name);
          backfillScopeProgress(slice.absPath, "slice");
          ensureSliceProofSurface(slice.absPath, readFrontmatter(specPath).id, slice.name);
          conformed.push({ scope: "slice", name: slice.name, frontmatter: fm });
        }

        const created = results.filter((r) => r.created);
        const fmChanged = conformed.filter((c) => c.frontmatter.changed);
        emit(out, { ok: true, mission: mission.name, created, results, conformed }, json, [
          `Repaired ${mission.name}: ${created.length} PROGRESS.md backfilled, ${fmChanged.length} frontmatter conformed`,
          ...created.map((r) => `  + PROGRESS ${r.scope}/${r.name}`),
          ...fmChanged.map((c) => `  ~ frontmatter ${c.scope}/${c.name}`),
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

/** Add the current authored node beside a legacy README without touching the
 * legacy file. Existing SPEC bytes stay in place. */
function ensureCurrentSpec(dir: string, nodePath: string | null, fallbackName: string): string | null {
  const specPath = path.join(dir, "SPEC.md");
  if (fs.existsSync(specPath)) return specPath;
  if (!nodePath || !fs.existsSync(nodePath)) return null;
  fs.copyFileSync(nodePath, specPath);
  ensureConventionFrontmatter(specPath, fallbackName);
  return specPath;
}

function ensureConventionFrontmatter(specPath: string, fallbackName: string): void {
  const content = fs.readFileSync(specPath, "utf8");
  const { frontmatter, body } = splitFrontmatter(content);
  const h2Intent = /^## Intent[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(body)?.[1]?.trim();
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  const updates: Record<string, unknown> = {};
  if (!(typeof frontmatter.intent === "string" && frontmatter.intent.trim().length > 0)) {
    preserveMalformedFrontmatterValue(frontmatter, updates, "intent");
    // One line: the slice indexer reads every frontmatter line, indented ones too, as its own field.
    updates.intent = h2Intent && !isPlaceholderOnlyBlock(h2Intent)
      ? h2Intent.replace(/\s+/g, " ")
      : h1 ?? titleFromSlug(fallbackName.replace(/^\d+-/, ""));
  }
  if (!Array.isArray(frontmatter.depends_on)) {
    preserveMalformedFrontmatterValue(frontmatter, updates, "depends_on");
    updates.depends_on = [];
  }
  if (Object.keys(updates).length > 0) updateFrontmatter(specPath, updates);
}

function ensureMissionNotesSurface(dir: string, mission: ReturnType<typeof findMission>): void {
  const notesPath = path.join(dir, NOTES_FILE_PRECEDENCE[0]);
  const resolved = resolveNotesFile(dir);
  if (resolved?.name === NOTES_FILE_PRECEDENCE[0]) return;
  if (resolved) {
    fs.copyFileSync(resolved.path, notesPath);
    return;
  }
  const rendered = renderNotesTemplate({
    mission_id: mission.id ?? mission.name,
    mission_name: typeof mission.frontmatter.intent === "string" ? mission.frontmatter.intent : mission.name,
    created_date: todayDateISO(),
  });
  fs.writeFileSync(notesPath, rendered.rendered, "utf8");
}

function ensureSliceProofSurface(dir: string, rawId: unknown, fallbackName: string): void {
  fs.mkdirSync(path.join(dir, "proof"), { recursive: true });
  const proofPath = path.join(dir, "PROOF.md");
  if (fs.existsSync(proofPath)) return;
  fs.writeFileSync(proofPath, renderSliceProofTemplate({
    id: typeof rawId === "string" ? rawId : fallbackName,
    title: titleFromSlug(fallbackName.replace(/^\d+-/, "")),
    slice: path.basename(dir),
    mission: path.basename(path.dirname(path.dirname(dir))),
  }), "utf8");
}

// ---------------------------------------------------------------------
// Approve (OPR.0.4.4.19 FR-9)
// ---------------------------------------------------------------------

// `rig scope slice|mission approve` — a THIN client of the daemon's ONE
// write path (POST /api/scope/approve): frontmatter stamp + append-only
// audit row land together daemon-side (no half-stamp by construction).
// STAGED: --scope spec ("the PRD matches my intent") | delivery (the
// terminal sign-off + future freeze trigger); omitted = delivery.
// DELEGATED: --on-behalf-of records whose decision this is in the audit
// notes; the actor stays the REAL invoking session (honest provenance).
// Two-regime rule (BR-6): approval is freeze/sign-off — NEVER proven-green.
function buildApproveCommand(tier: "slice" | "mission"): Command {
  return new Command("approve")
    .description(
      tier === "slice"
        ? "Approve a slice: writes the frontmatter stamp + an append-only audit row (daemon-side, one operation). --scope spec = the PLAN-LOCK (PRD-matches-intent; this artifact set gets built); delivery (default) = the PROOF-LOCK (terminal sign-off). Approval is freeze/sign-off, never proven-green. Conventions SSOT: docs/reference/sdlc-conventions.md (installed: $OPENRIG_HOME/reference/sdlc-conventions.md)."
        : "Approve a mission: same staged/delegated semantics as slice approve, at mission tier."
    )
    .argument(tier === "slice" ? "<slice-path>" : "<mission>", tier === "slice" ? "Slice path (absolute, relative, or NN-slug)" : "Mission name")
    .option("--mission <name>", tier === "slice" ? "Hint mission when slice-path is just NN-slug" : "(unused at mission tier)")
    .option("--scope <scope>", "Approval scope: spec | delivery (default delivery)")
    .option("--actor <session>", "(deprecated, ignored) approver is derived from the seat env (X-OpenRig-Session)")
    .option("--on-behalf-of <human>", "Record the delegation: whose decision this stamp records (actor stays the real invoking session)")
    .option("--re-approve", "OPR.0.5.0.18 amend/re-stamp: supersede an existing stamp with a new reasoned attestation (prior preserved in the append-only audit log). Requires --reason.")
    .option("--reason <why>", "Why the stamp is being amended (required with --re-approve; recorded on the audit row)")
    .option("--locked-artifacts <paths>", "PLAN-LOCK ONLY (--scope spec): comma-separated slice-relative paths naming the artifact set this lock freezes — replaces the derived default entirely. Each file must exist. Without it, a derivation that would freeze only a missing/scaffold PRD refuses.")
    .option("--json", "Machine-readable output")
    .action(async (target: string, opts: {
      mission?: string;
      scope?: string;
      actor?: string;
      onBehalfOf?: string;
      reApprove?: boolean;
      reason?: string;
      lockedArtifacts?: string;
      json?: boolean;
    }, command: Command) => {
      const out = makeStdout();
      const json = Boolean(opts.json);
      try {
        if (opts.scope !== undefined && opts.scope !== "spec" && opts.scope !== "delivery") {
          throw new ScopeCliError({
            fact: `Unknown --scope value "${opts.scope}".`,
            consequence: "Command did not run.",
            action: "Pick one of: spec, delivery (omit for delivery).",
          });
        }
        // OPR.0.5.0.18 — fail the flag misuse fast and locally (the daemon
        // enforces the same contract; this just saves the round-trip).
        if (opts.reApprove && (!opts.reason || opts.reason.trim().length === 0)) {
          throw new ScopeCliError({
            fact: "--re-approve without --reason.",
            consequence: "A re-stamp is a reasoned deliberate act; nothing was written.",
            action: 'Re-run with --reason "<why>" describing what changed since the prior attestation.',
          });
        }
        if (opts.reason && !opts.reApprove) {
          throw new ScopeCliError({
            fact: "--reason was passed without --re-approve.",
            consequence: "A first-time approval carries no amendment reason; nothing was written.",
            action: "Drop --reason for a first approval, or add --re-approve to amend an existing stamp.",
          });
        }
        // B14 — the explicit set is a PLAN-LOCK concept; on a delivery approval it
        // would silently do nothing, and silence around lock content is the defect.
        const lockedArtifactsList = typeof opts.lockedArtifacts === "string"
          ? opts.lockedArtifacts.split(",").map((p) => p.trim()).filter((p) => p.length > 0)
          : null;
        if (lockedArtifactsList && (tier !== "slice" || opts.scope !== "spec")) {
          throw new ScopeCliError({
            fact: "--locked-artifacts applies only to a slice plan-lock (--scope spec).",
            consequence: "Nothing was written.",
            action: "Re-run with --scope spec, or drop the flag for a delivery/mission approval.",
          });
        }
        // P21: the approver is DERIVED from the seat env (X-OpenRig-Session, stamped by DaemonClient
        // from OPENRIG_SESSION_NAME) — never a flag/body claim. --actor is deprecated + ignored. Fail
        // early with a friendly message if the env is unset (else the daemon returns 400 actor_required —
        // no seat identity to attribute the write to; P18 retired the 401 refusal).
        if (!process.env.OPENRIG_SESSION_NAME) {
          throw new ScopeCliError({
            fact: "No seat identity: OPENRIG_SESSION_NAME is unset (the approver is derived from the seat env, not a flag).",
            consequence: "The daemon has no seat identity to attribute the approval write to (400 actor_required — a missing parameter, not a distrust refusal).",
            action: "Run from a managed seat (OPENRIG_SESSION_NAME set).",
          });
        }
        // Resolve the scope target LOCALLY (rich NN-slug resolution), then
        // send the canonical missions-root-relative path to the daemon.
        // #995 — approve is the one scope write that happens inside the DAEMON.
        // The resolved root travels WITH the request so the daemon stamps the
        // tree the caller named instead of its own; strictOverride stops a
        // named workspace without a missions/ directory from falling back to
        // the configured root, which would stamp a tree nobody named.
        const missionsRoot = resolveMissionsRoot({
          override: getOpts(command).workspace,
          strictOverride: true,
          ...(tier === "slice" ? { targetPath: target } : { quietOtherProjects: path.isAbsolute(target) }),
        });
        let scopeAbsPath: string;
        if (tier === "slice") {
          const slice = findSlice(missionsRoot, target, opts.mission ?? null);
          scopeAbsPath = slice.absPath;
        } else {
          const mission = findMission(missionsRoot, target);
          scopeAbsPath = mission.absPath;
        }
        const scopePath = path.relative(missionsRoot, scopeAbsPath).split(path.sep).join("/");

        const lifecycleDeps = realDeps();
        const status = await getDaemonStatus(lifecycleDeps);
        if (!daemonMayAnswer(status)) {
          throw new ScopeCliError({
            fact: statusGuardMessage(status).fact, // B8-1b: down ≠ busy
            consequence: "scope approve writes the stamp + audit row through the daemon (one operation).",
            action: "Start it with: rig daemon start",
          });
        }
        const client = new DaemonClient(getDaemonUrl(status));
        const res = await client.post<Record<string, unknown>>("/api/scope/approve", {
          scopeTier: tier,
          scopePath,
          missionsRoot,
          approvalScope: opts.scope,
          // P21: no body actorSession — the daemon derives the approver from the transport header.
          onBehalfOf: opts.onBehalfOf ?? null,
          reApprove: opts.reApprove === true,
          reason: opts.reason ?? null,
          lockedArtifacts: lockedArtifactsList,
        });
        if (res.status >= 400) {
          const err = res.data as { error?: string; message?: string; action?: string };
          throw new ScopeCliError({
            fact: `Approve failed (${err.error ?? res.status}): ${err.message ?? "unknown error"}.`,
            consequence: "No stamp and no audit row were left behind (no half-stamp).",
            action: err.error === "already_approved"
              ? 'The scope already carries this stamp; amend it with --re-approve --reason "<why>" (new attestation; prior preserved in the audit log).'
              : err.action ?? "Fix the named issue and re-run.",
          });
        }
        const data = res.data;
        emit(out, { ok: true, ...data }, json, [
          `${data.reApproved ? "Re-approved" : "Approved"} (${String(data.approvalScope)}) ${tier} ${String(data.scopeId)} — ${String(data.approvedBy)} at ${String(data.approvedAt)}${data.onBehalfOf ? ` on behalf of ${String(data.onBehalfOf)}` : ""}`,
          ...(data.reApproved
            ? [`Superseded prior attestation: ${String(data.priorApprovedBy)} at ${String(data.priorApprovedAt ?? "?")} (preserved in the audit log)`]
            : []),
          `Audit action: ${String(data.actionId)} (scope_path=${String(data.scopePath)})`,
        ]);
      } catch (err) {
        fail(err, json, out);
      }
    });
}

// ---------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------

/**
 * Advisory-only: a work node carrying BOTH authored files.
 *
 * SPEC.md wins and nothing here blocks — but a shadowed README.md is a real hazard worth naming,
 * because every surface that still reads the legacy name is quietly reading the OTHER file. Low
 * severity on purpose: a state to notice, not a failure to gate on.
 */
function shadowedNodeFileFinding(dir: string, level: "mission" | "slice"): {
  kind: "shadowed_node_file"; severity: "low"; path: string; message: string; remediation: string;
} | null {
  if (!fs.existsSync(path.join(dir, "SPEC.md")) || !fs.existsSync(path.join(dir, "README.md"))) return null;
  return {
    kind: "shadowed_node_file",
    severity: "low",
    path: dir,
    message: `${level} has BOTH SPEC.md and README.md; SPEC.md is the authored node file and wins, so README.md is shadowed and any surface still reading the legacy name sees different content.`,
    remediation: "Fold anything still needed from README.md into SPEC.md and remove the shadowed file. Advisory only — nothing is blocked.",
  };
}

/**
 * Advisory-only: another mission has a slice folder of the same name. The slice list and the routes that
 * find a slice by name keep one slice per name, so the others are hidden there with no sign they exist.
 * Twin of the daemon's finding of the same name.
 */
function sharedSliceNameFinding(missionsRoot: string, missionName: string, sliceName: string): {
  kind: "slice_name_shared"; severity: "low"; path: string; message: string; remediation: string;
} | null {
  let others: string[];
  try {
    others = fs.readdirSync(missionsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== missionName
        && fs.statSync(path.join(missionsRoot, e.name, "slices", sliceName), { throwIfNoEntry: false })?.isDirectory() === true)
      .map((e) => e.name)
      .sort();
  } catch {
    return null;
  }
  if (others.length === 0) return null;
  return {
    kind: "slice_name_shared",
    severity: "low",
    path: path.join(missionsRoot, missionName, "slices", sliceName),
    message: `Mission ${others.join(", ")} also ${others.length === 1 ? "has" : "have"} a slice named "${sliceName}". The slice list (GET /api/slices) and the routes that find a slice by name keep one slice per name, so all but one of these slices are hidden there.`,
    remediation: "Rename one of the slice folders so each slice name is unique across missions. Advisory only — nothing is blocked.",
  };
}

/**
 * Advisory-only: slice folders of this mission (slices/ and closed/) that declare the same ID.
 * Twin of the daemon's finding of the same name.
 */
function sharedSliceIdFindings(missionDir: string): Array<{
  kind: "slice_id_shared"; severity: "low"; path: string; message: string; remediation: string;
}> {
  const refsById = new Map<string, string[]>();
  for (const { id, absPath, name } of listSlices({ name: path.basename(missionDir), absPath: missionDir }, "all")) {
    if (id === null) continue;
    refsById.set(id, [...(refsById.get(id) ?? []), `${path.basename(path.dirname(absPath))}/${name}`]);
  }
  return [...refsById]
    .filter(([, refs]) => refs.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, refs]) => ({
      kind: "slice_id_shared",
      severity: "low",
      path: missionDir,
      message: `Slices ${refs.sort().join(", ")} share the ID "${id}".`,
      remediation: "Give each slice its own ID by editing its frontmatter. Advisory only — nothing is changed or blocked.",
    }));
}

/** Show the inherited workspace route because Commander lists a parent option only in the parent's help. */
export function scopeWorkspaceHelp(tier: "slice" | "mission", verb?: string): string {
  return `
Workspace: the parent option --workspace selects the missions root this command reads.
  rig scope --workspace <project root> ${tier} ${verb ?? "<verb>"} ...
A project root uses its project.yaml missions.root, else its missions/ folder; a
folder named missions is used as is. Use it for a catalog project, for example
$(rig config get workspace.projects_root)/<project>. Without --workspace,
OPENRIG_WORK_ROOT applies, then the project whose workspace.yaml entry lists
this seat's rig, then the configured workspace.slices_root (and the other
catalogued projects are named, with the --workspace value for each). A mission
missing here is looked up by name in the other catalogued projects; scope never
switches project by itself.`;
}

export function scopeCommand(): Command {
  const cmd = new Command("scope")
    .description("Scope tree primitive: missions, slices, sub-slices (per conventions/scope-and-versioning)")
    .option("--workspace <path>", "Workspace root; use its project.yaml missions.root, else missions/. A directory named missions without its own missions/ child is used directly. If the tree is missing, fall back to configured workspace.slices_root, except slice create and approve, which refuse, and mission create, which refuses a path that isn't an existing directory and otherwise creates the missions tree inside it. Without this flag, OPENRIG_WORK_ROOT is tried first with the same exceptions, then the catalogued project that lists this seat's rig; on the configured root, the other catalogued projects are named with the value of this flag for each.");

  const slice = new Command("slice").description("Slice-tier commands");
  slice.addCommand(buildSliceLsCommand());
  slice.addCommand(buildSliceShowCommand());
  slice.addCommand(buildSliceCreateCommand());
  slice.addCommand(buildSliceSetCommand());
  slice.addCommand(buildSliceShipCommand());
  slice.addCommand(buildSliceCloseCommand());
  slice.addCommand(buildSliceMoveCommand());
  slice.addCommand(buildSliceProgressCommand());
  slice.addCommand(buildSliceRepairCommand());
  slice.addCommand(buildSliceStageCommand());
  slice.addCommand(buildSliceVerifiedCommand());
  slice.addCommand(buildApproveCommand("slice"));
  cmd.addCommand(slice);

  const mission = new Command("mission").description("Mission-tier commands");
  mission.addCommand(buildMissionLsCommand());
  mission.addCommand(buildMissionShowCommand());
  mission.addCommand(buildMissionCreateCommand());
  mission.addCommand(buildMissionParentCommand());
  mission.addCommand(buildMissionSetCommand());
  mission.addCommand(buildMissionGraphCommand());
  mission.addCommand(buildMissionProgressCommand());
  mission.addCommand(buildMissionRepairCommand());
  mission.addCommand(buildMissionStageCommand());
  mission.addCommand(buildMissionVerifiedCommand());
  mission.addCommand(buildApproveCommand("mission"));
  cmd.addCommand(mission);
  for (const [tier, group] of [["slice", slice], ["mission", mission]] as const) {
    group.addHelpText("after", scopeWorkspaceHelp(tier));
    for (const verb of group.commands) verb.addHelpText("after", scopeWorkspaceHelp(tier, verb.name()));
  }
  cmd.addCommand(buildResolveNotesCommand());
  cmd.addCommand(buildAuditCommand());

  return cmd;
}

// Re-exports for tests.
export { DEFAULT_PROJECT_PREFIX, splitFrontmatter };
