import { Hono, type Context } from "hono";
import { proofSourceObservation } from "../domain/proof/source-watch.js";
import * as path from "node:path";
import { ProofPreparations } from "./proof-preparations.js";
import type { SliceIndexer } from "../domain/slices/slice-indexer.js";
import type { EventBus } from "../domain/event-bus.js";
import { JudgmentError, evidenceAt, readSliceReadiness, readMissionReadiness, readProjectReadinessAsync, recordJudgment, resolveProofScope, resolveProjectRoot, type JudgeInput } from "../domain/proof/judgments.js";
import { requireSenderIdentity, resolveRecordedProvenance, transportSenderSession } from "./require-sender-identity.js";
import { projectById, projectCatalogPaths, sameProjectRoot } from "../domain/workspace/project-read.js";
import { ProjectReadError, rigFromSession, selectRigProject } from "../domain/workspace/project-catalog.js";

// #132 — `<project-id>:<scope>` names a scope inside one workspace-catalog project. Project ids share the
// catalog's id grammar, which cannot contain "/", so an ordinary mission/slice path never matches. A Windows
// absolute path (`C:\\…`, `C:/…`) is never project-qualified, even though `C` would fit the grammar. Nor is a
// scope that already exists as written: a mission folder may contain a colon (`alpha:trial/slices/01-t001`), and
// such paths keep resolving as they always have. The prefix qualifies only when it names a catalogued project.
const QUALIFIED_SCOPE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):(.*)$/;

export function proofRoutes(): Hono {
  const app = new Hono();
  // Opaque, bounded daemon-local capabilities: request fields alone cannot select
  // an old root. A daemon restart invalidates them and requires a fresh read.
  const preparations = new ProofPreparations();
  app.onError((e, c) => {
    if (e instanceof JudgmentError) return c.json({ error: e.code, message: e.message }, e.status as 400);
    return c.json({ error: "proof_unavailable", message: e.message }, 503);
  });
  const indexer = (c: { get: (key: never) => unknown }): SliceIndexer => {
    const value = c.get("sliceIndexer" as never) as SliceIndexer | undefined;
    if (!value?.isReady()) throw new JudgmentError("workspace_unavailable", "Configure the daemon workspace before reading or recording judgments", 503);
    return value;
  };
  /**
   * The missions root a proof read/judgment resolves against. Unqualified scopes keep the daemon's
   * selected workspace (`workspace.slices_root`). A project named by `--project`/`project` or by a
   * `<project-id>:` scope prefix resolves through the workspace catalog entry's root and missions root,
   * so contained() is then applied per project root.
   */
  /** Whether `scope` names an existing directory, as written, under `root` (never outside it). */
  const existsAt = (root: string | null, scope: string) => {
    if (!root) return false;
    try { resolveProofScope(root, scope); return true; } catch { return false; }
  };
  /** A catalog failure as the proof routes report it, whichever form (prefix or --project) named the project. */
  const catalogError = (e: unknown) => e instanceof ProjectReadError
    ? new JudgmentError(e.code, e.message, e.code === "project_not_found" ? 404 : e.code === "invalid_project" ? 400 : 409)
    : e;
  /** A catalog project by id, or null when the catalog has no such project (other catalog failures still throw). */
  const catalogued = (c: Parameters<typeof indexer>[0], id: string) => {
    try { return projectById(c, id); }
    catch (e) { if (e instanceof ProjectReadError && (e.code === "project_not_found" || e.code === "invalid_project")) return null; throw catalogError(e); }
  };
  const workspaceRoot = (c: Parameters<typeof indexer>[0]) => {
    const value = c.get("sliceIndexer" as never) as SliceIndexer | undefined;
    return value?.isReady() ? value.slicesRoot : null;
  };
  const target = (c: Context, rawScope: string | undefined, project: unknown, expectedRoot?: unknown, expectedProject?: unknown, expectedMissionsRoot?: unknown, receipt?: unknown) => {
    const warnings: string[] = [];
    if (project !== undefined && typeof project !== "string") throw new JudgmentError("judgment_invalid", "Project must be a catalog project id");
    if (expectedRoot !== undefined && typeof expectedRoot !== "string") throw new JudgmentError("judgment_invalid", "projectRoot must be the root a prepared read returned");
    if (expectedProject !== undefined && expectedProject !== null && typeof expectedProject !== "string") throw new JudgmentError("judgment_invalid", "expectedProject must be the project id a prepared read returned, or null");
    if (expectedMissionsRoot !== undefined && typeof expectedMissionsRoot !== "string") throw new JudgmentError("judgment_invalid", "expectedMissionsRoot must be the missions root a prepared read returned");
    let qualified = rawScope === undefined || path.win32.isAbsolute(rawScope) ? null : QUALIFIED_SCOPE.exec(rawScope);
    if (qualified) {
      // Disambiguate against the caller's selected project before treating a colon as a prefix.
      const flagged = project !== undefined ? catalogued(c, project) : null;
      let literalRoot = flagged ? flagged.missionsRoot : project === undefined ? workspaceRoot(c) : null;
      if (project === undefined) {
        const rig = rigFromSession(transportSenderSession(c as never));
        if (rig && c.get("settingsStore" as never)) {
          try {
            const selected = selectRigProject(projectCatalogPaths(c).catalog, rig);
            if (selected) literalRoot = projectById(c, selected.id).missionsRoot;
          } catch (e) {
            // An explicit prefix can still select a project when the rig default is ambiguous or unavailable.
            // An unqualified path goes through selection below and reports that error there.
            if (!(e instanceof ProjectReadError)) throw e;
            literalRoot = null;
          }
        }
      }
      if (existsAt(literalRoot, rawScope!) || !catalogued(c, qualified[1]!)) qualified = null;
    }
    if (qualified && project !== undefined && project !== qualified[1]) throw new JudgmentError("project_conflict", `Scope names project ${qualified[1]} but --project names ${project}; select one project`);
    const scope = qualified ? qualified[2]! : rawScope;
    let id = qualified?.[1] ?? project;
    let selectedBy = id === undefined ? "workspace" : "explicit";
    if (id === undefined) {
      const session = transportSenderSession(c as never);
      const rig = rigFromSession(session);
      if (rig && c.get("settingsStore" as never)) {
        try {
          const selected = selectRigProject(projectCatalogPaths(c).catalog, rig);
          if (selected) { id = selected.id; selectedBy = "rig"; }
        } catch (e) {
          if (c.req.method === "POST" && e instanceof ProjectReadError && e.code === "workspace_catalog_invalid"
            && (typeof expectedProject !== "string" || expectedMissionsRoot === undefined)) throw catalogError(e);
          warnings.push(`Rig project selection failed: ${e instanceof Error ? e.message : String(e)}; using configured workspace. Fix the catalog or select with --project or a project: prefix.`);
        }
      }
    }
    let selectedProject: ReturnType<typeof projectById> | undefined;
    if (id !== undefined) {
      try { selectedProject = projectById(c, id); }
      catch (e) {
        if (selectedBy !== "rig" && !(expectedProject !== undefined && expectedMissionsRoot !== undefined)) throw catalogError(e);
        warnings.push(`Rig project '${id}' is unavailable: ${e instanceof Error ? e.message : String(e)}; using configured workspace. Fix the project or select with --project or a project: prefix.`);
        id = undefined;
      }
    }
    if (expectedProject !== undefined && expectedMissionsRoot !== undefined) {
      const currentRoot = selectedProject?.missionsRoot ?? workspaceRoot(c);
      const changed = expectedProject !== (selectedProject?.id ?? null)
        || !currentRoot || !sameProjectRoot(expectedMissionsRoot as string, currentRoot)
        || (typeof expectedRoot === "string" && (!selectedProject || !sameProjectRoot(expectedRoot, selectedProject.root)));
      if (changed) {
        const preparedMissions = expectedMissionsRoot as string;
        const preparedRoot = typeof expectedRoot === "string" ? expectedRoot : path.dirname(preparedMissions);
        const verified = preparations.verify(receipt, { session: transportSenderSession(c as never) ?? null, scope: rawScope,
          project: expectedProject as string | null, root: preparedRoot, missions: preparedMissions });
        if (!verified) {
          throw new JudgmentError("project_changed", "Prepared root receipt is invalid or no longer matches; read the proof again", 409);
        }
        warnings.push(`Project selection changed since preparation; judging against the prepared root ${preparedMissions}. Select explicitly with --project or a project: prefix.`);
        return { root: verified.missions, evidenceRoot: verified.root, scope, owner: null,
          project: expectedProject === null ? null : { id: expectedProject as string, root: verified.root, selectedBy: "prepared" }, warnings };
      }
    }
    if (id === undefined) {
      const owner = indexer(c);
      if (expectedProject !== undefined && expectedProject !== null) throw new JudgmentError("project_changed", "The prepared project is no longer selected; read the proof again", 409);
      if (typeof expectedMissionsRoot === "string" && !sameProjectRoot(expectedMissionsRoot, owner.slicesRoot)) throw new JudgmentError("project_changed", "The selected missions root changed since preparation; read the proof again", 409);
      if (typeof expectedRoot === "string" && !sameProjectRoot(expectedRoot, path.dirname(owner.slicesRoot))) {
        throw new JudgmentError("project_changed", "The prepared project is no longer selected; read the proof again", 409);
      }
      return { root: owner.slicesRoot, evidenceRoot: path.dirname(owner.slicesRoot), scope, owner, project: null, warnings };
    }
    // Evidence is prepared against the project root (where project.yaml lives), the same root recordJudgment derives,
    // so prepared references still match at judgment time under a nested authored missions.root.
    const p = selectedProject!;
    if (expectedProject !== undefined && expectedProject !== p.id) throw new JudgmentError("project_changed", "The selected project changed since preparation; read the proof again", 409);
    // A judgment carries the root its prepared read resolved: if the catalog now maps the id elsewhere, refuse
    // rather than record against a different project.
    if (typeof expectedRoot === "string" && !sameProjectRoot(expectedRoot, p.root)) throw new JudgmentError("project_changed", `Project ${id} now resolves to ${p.root}, not the ${expectedRoot} the prepared read used; read the proof again`, 409);
    return { root: p.missionsRoot, evidenceRoot: p.root, scope, owner: null, project: { id: p.id, root: p.root, selectedBy }, warnings };
  };
  // Catalog-project reads have no source watcher (it observes the daemon's selected workspace only), so their
  // freshness is reported as unverified rather than borrowing the selected workspace's state.
  const observation = (c: Parameters<typeof indexer>[0], project: { id: string; root: string } | null) =>
    project ? { state: "unavailable" as const, revision: "unverified" } : proofSourceObservation(c);
  app.get("/", async c => {
    const { root, evidenceRoot, scope, project, warnings } = target(c, c.req.query("scope"), c.req.query("project"), c.req.query("projectRoot"));
    const preparationReceipt = preparations.issue({ session: transportSenderSession(c as never) ?? null, scope: c.req.query("scope"), project: project?.id ?? null, root: project?.root ?? evidenceRoot, missions: root });
    const common = { preparationReceipt, sourceObservation: observation(c, project), ...(warnings.length ? { warnings } : {}), ...(project ? { project: { ...project, missionsRoot: root } } : { selection: { selectedBy: "workspace", missionsRoot: root } }) };
    // A catalog project's own root bounds policy, scope identity and evidence (never an ancestor's project.yaml).
    const bound = project?.root;
    if (!scope) {
      const result = await readProjectReadinessAsync(root, undefined, bound);
      return c.json({ ...result, ...common, sourceObservation: observation(c, project) });
    }
    const dir = resolveProofScope(root, scope);
    if (path.basename(path.dirname(dir)) !== "slices") return c.json({ ...readMissionReadiness(dir, undefined, bound), ...common });
    const refs = c.req.queries("evidence") ?? [];
    // A catalog project prepares against its own root; an unqualified read uses the owning project root (#394).
    let preparedRoot = evidenceRoot;
    if (refs.length && !project) {
      try { preparedRoot = resolveProjectRoot(dir); }
      catch { /* Manifestless legacy reads retain their existing preparation root. */ }
    }
    return c.json({ ...readSliceReadiness(dir, undefined, undefined, bound), ...common, ...(refs.length ? { preparedEvidence: refs.map(ref => evidenceAt(preparedRoot, dir, ref)) } : {}) });
  });
  app.post("/judge", async c => {
    const body = await c.req.json<JudgeInput & { actorSession?: string; project?: string; projectRoot?: string; expectedProject?: string | null; expectedMissionsRoot?: string; preparationReceipt?: string }>().catch(() => null);
    if (!body || typeof body.scope !== "string" || typeof body.item !== "string" || typeof body.expectedRevision !== "string" || !(body.expectedPrevious === null || typeof body.expectedPrevious === "string") || (body.evidence !== undefined && (!Array.isArray(body.evidence) || body.evidence.some(e => typeof e !== "string")))) throw new JudgmentError("judgment_invalid", "Provide scope, item, expected revision/predecessor and evidence references; rig proof judge resolves these in the ordinary path");
    if ((body.actorSession !== undefined && typeof body.actorSession !== "string") || typeof body.reason !== "string" || (body.operationId !== undefined && (typeof body.operationId !== "string" || !body.operationId.trim())) || (body.subject !== undefined && (!body.subject || typeof body.subject !== "object" || typeof body.subject.kind !== "string" || typeof body.subject.ref !== "string")) || (body.replace !== undefined && typeof body.replace !== "boolean")) throw new JudgmentError("judgment_invalid", "Reason, operation identity and subject must have their declared types");
    if (body.expectedEvidence !== undefined && (!Array.isArray(body.expectedEvidence) || body.expectedEvidence.some(e => !e || typeof e.ref !== "string" || typeof e.sha256 !== "string"))) throw new JudgmentError("judgment_invalid", "Expected evidence must be prepared reference/digest pairs");
    if (body.subject?.comparison !== undefined && typeof body.subject.comparison !== "string") throw new JudgmentError("judgment_invalid", "Comparison must be an evidence reference");
    const identity = requireSenderIdentity(c, { verb: "proof judgment", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const { project: _project, projectRoot: _projectRoot, expectedProject: _expectedProject, expectedMissionsRoot: _expectedMissionsRoot, preparationReceipt: _receipt, ...input } = body;
    const { root, scope, owner, project, warnings } = target(c, body.scope, body.project, body.projectRoot, body.expectedProject, body.expectedMissionsRoot, body.preparationReceipt);
    const result = recordJudgment(root, { ...input, scope: scope! }, identity.session, resolveRecordedProvenance(c, identity), project?.root);
    owner?.invalidate();
    // The receipt is already durable. A lost notification must not turn a committed write into a claimed rollback.
    let notification = "unchanged";
    if (!result.replayed) {
      try {
        const bus = c.get("eventBus" as never) as EventBus | undefined;
        if (!bus) notification = "unavailable; direct reads are current, quiet refresh repairs views";
        else { bus.emit({ type: "proof.judged", scope: body.scope, revision: result.readiness.revision }); notification = "emitted"; }
      } catch { notification = "unavailable; quiet refresh repairs views"; }
    }
    return c.json({ ...result, ...(warnings.length ? { warnings } : {}), ...(project ? { project } : { selection: { selectedBy: "workspace", missionsRoot: root } }), notification }, result.replayed ? 200 : 201);
  });
  return app;
}
