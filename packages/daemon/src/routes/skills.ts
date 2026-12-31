// Slice 28 Checkpoint C-3 — Skill library HTTP routes.
//
// SC-29 EXCEPTION #11 cumulative (verbatim declaration at
// packages/daemon/src/routes/plugins.ts header; this file adds the skill
// surface symmetric with the plugin endpoints landed in C-1):
//
// Slice 28 SKILL-side scope (additive read-only endpoints):
//   GET /api/skills/library                          → LibrarySkillPublic[]
//   GET /api/skills/:id/files/list?path=<rel>        → file listing
//   GET /api/skills/:id/files/read?path=<rel>        → file content
//
// Why this exists: see velocity-qa BLOCKING verdict for slice 28 C-final
// — on the founder-walk VM the daemon's
// allowlist doesn't include the openrig source tree, so the prior
// useLibrarySkills 3-path probe over /api/files/list couldn't reach
// `packages/daemon/specs/agents/shared/skills`. Daemon-owned discovery
// resolves shared-skills via the daemon install path (symmetric with how
// /api/plugins/:id/files/* resolve via pluginDiscoveryService).

import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SkillLibraryDiscoveryService } from "../domain/skill-library-discovery.js";
import {
  resolveAllowedDirectory,
  resolveAllowedFile,
  FilePathSafetyError,
  type AllowlistRoot,
} from "../domain/files/path-safety.js";
import { sha256Hex } from "../domain/files/file-write-service.js";
import { FILE_READ_TRUNCATION_BYTES } from "./files.js";
import type { Context } from "hono";
import type Database from "better-sqlite3";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SessionTransport } from "../domain/session-transport.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import { applySeatSkills, bootstrapLineChoice, inspectSeatSkills, resolveSeat, seatRunning } from "../domain/seat-skill-apply.js";
import { seatSkillPathsForNode, type SeatSkillSelection } from "../domain/seat-skill-storage.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";

type ContextGetter = (key: string) => unknown;

function getService(c: { get: ContextGetter }): SkillLibraryDiscoveryService | undefined {
  return c.get("skillLibraryDiscoveryService" as never) as SkillLibraryDiscoveryService | undefined;
}

function skillRootAllowlist(absolutePath: string): AllowlistRoot[] {
  // Synthetic single-root allowlist scoped to the skill's folder.
  // Same pattern as pluginRootAllowlist (plugins.ts) — reuses the
  // existing path-safety helpers via a one-element allowlist.
  let canonical: string;
  try {
    canonical = fs.realpathSync(absolutePath);
  } catch {
    canonical = path.resolve(absolutePath);
  }
  return [{ name: "skill", canonicalPath: canonical }];
}

function pathSafetyErrorResponse(
  c: { json: (body: unknown, status?: number) => Response },
  err: FilePathSafetyError,
): Response {
  const status =
    err.code === "root_unknown" ? 400
    : err.code === "path_invalid" || err.code === "path_escape" ? 400
    : err.code === "stat_failed" ? 404
    : err.code === "not_a_file" || err.code === "not_a_directory" ? 400
    : 500;
  return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
}

export function skillsRoutes(): Hono {
  const router = new Hono();

  // GET /library — consolidated skill list (workspace + openrig-managed).
  router.get("/library", (c) => {
    const service = getService(c);
    if (!service) return c.json({ error: "skill_library_unavailable" }, 503);
    return c.json(service.listLibrarySkillsPublic());
  });

  // GET /:id/files/list — list a directory inside the skill folder.
  // Mounted BEFORE any bare /:id route (defensive — there's no current
  // bare /:id endpoint, but the order discipline matches plugins.ts).
  router.get("/:id/files/list", (c) => {
    const service = getService(c);
    if (!service) return c.json({ error: "skill_library_unavailable" }, 503);
    const id = c.req.param("id");
    const skill = service.getSkill(id);
    if (!skill) return c.notFound();
    const relativePath = c.req.query("path") ?? "";
    try {
      const allowlist = skillRootAllowlist(skill.absolutePath);
      const resolved = resolveAllowedDirectory(allowlist, "skill", relativePath);
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      return c.json({
        skillId: id,
        path: relativePath,
        entries: entries
          .map((entry) => {
            const fullPath = path.join(resolved, entry.name);
            let stat: fs.Stats | null = null;
            try { stat = fs.statSync(fullPath); } catch { /* skip stat-failed */ }
            return {
              name: entry.name,
              type: entry.isDirectory() ? "dir" as const : entry.isFile() ? "file" as const : "other" as const,
              size: stat?.isFile() ? stat.size : null,
              mtime: stat ? stat.mtime.toISOString() : null,
            };
          })
          .sort((a, b) => {
            if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
            return a.name.localeCompare(b.name);
          }),
      });
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "list_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // GET /:id/files/read — read a file inside the skill folder.
  router.get("/:id/files/read", (c) => {
    const service = getService(c);
    if (!service) return c.json({ error: "skill_library_unavailable" }, 503);
    const id = c.req.param("id");
    const skill = service.getSkill(id);
    if (!skill) return c.notFound();
    const relativePath = c.req.query("path") ?? "";
    if (!relativePath) return c.json({ error: "path_required" }, 400);
    try {
      const allowlist = skillRootAllowlist(skill.absolutePath);
      const resolved = resolveAllowedFile(allowlist, "skill", relativePath);
      const stat = fs.statSync(resolved);
      const fullContent = fs.readFileSync(resolved);
      const truncated = stat.size > FILE_READ_TRUNCATION_BYTES;
      const returnedContent = truncated
        ? fullContent.subarray(0, FILE_READ_TRUNCATION_BYTES)
        : fullContent;
      return c.json({
        skillId: id,
        path: relativePath,
        absolutePath: resolved,
        content: returnedContent.toString("utf-8"),
        mtime: stat.mtime.toISOString(),
        contentHash: sha256Hex(fullContent),
        size: stat.size,
        truncated,
        truncatedAtBytes: truncated ? FILE_READ_TRUNCATION_BYTES : null,
        totalBytes: stat.size,
      });
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "read_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // OPR.0.7.0.13 (B): one seat's own skills. GET reads what it has on disk and what its current occupant was last sent;
  // POST /seat/apply reconciles its selection (as its spec declares it today, or its stored one when the spec can't be
  // read) and, for a Codex seat whose occupant hasn't been sent this list, sends it once through the transport and
  // reports exactly what the transport saw.
  const seatContext = (c: Context, session: string | undefined) => {
    if (!session) return { error: "a seat session is required (the CLI sends this seat's own with --seat self)" } as const;
    const db = c.get("db" as never) as Database.Database | undefined;
    if (!db) return { error: "the daemon database is unavailable" } as const;
    const resolved = resolveSeat(db, session);
    if (!resolved.ok) return { error: resolved.error, notFound: true, unsupportedRuntime: resolved.unsupportedRuntime } as const;
    const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
    // The occupant's generation keys its delivery history; whether its agent runs is the session's own status, apart.
    const occupant = registry?.currentOccupantTenure(resolved.seat.nodeId)?.generationUuid ?? null;
    return { seat: resolved.seat, occupant, running: seatRunning(db, resolved.seat.nodeId) } as const;
  };

  // Discussion #5420: the seat's skills as its spec declares them today, resolved as a launch resolves them (the seat resolution
  // a restore uses), or why that couldn't be read; undefined on a daemon without that resolution.
  type SeatSkillSelector = { seatSkillSelection?: (rigId: string, nodeId: string) => Promise<{ ok: true; selection: SeatSkillSelection } | { ok: false; reason: string }> };
  const seatToday = async (c: Context, seat: { rigId: string; nodeId: string }): Promise<{ ok: true; selection: SeatSkillSelection } | { ok: false; reason: string } | undefined> => {
    const pod = c.get("podInstantiator" as never) as SeatSkillSelector | undefined;
    return pod?.seatSkillSelection
      ? await pod.seatSkillSelection(seat.rigId, seat.nodeId).catch((error: unknown) => ({ ok: false as const, reason: (error as Error).message }))
      : undefined;
  };
  const compareWith = (today: Awaited<ReturnType<typeof seatToday>>) => today ? (today.ok ? today.selection : { unavailable: today.reason }) : undefined;

  router.get("/seat", async (c) => {
    const session = c.req.query("session");
    const ctx = seatContext(c, session);
    // #2895 (b): reading a seat that keeps no seat skills is not a failure; the note says why there is nothing to list.
    if ("unsupportedRuntime" in ctx && ctx.unsupportedRuntime) {
      return c.json({ seat: { sessionName: session, runtime: ctx.unsupportedRuntime }, unsupported: true, note: ctx.error,
        storage: null, skills: [], catalogDigest: null, occupant: null, delivery: null });
    }
    if ("error" in ctx) return c.json({ error: ctx.error }, "notFound" in ctx ? 404 : 400);
    const store = c.get("settingsStore" as never) as SettingsStore | undefined;
    const line = store ? bootstrapLineChoice(store) : null;
    return c.json(inspectSeatSkills(ctx.seat, ctx.occupant, c.get("db" as never) as Database.Database, line, compareWith(await seatToday(c, ctx.seat)), ctx.running));
  });

  router.post("/seat/apply", async (c) => {
    let body: { session?: string; waitForIdleMs?: number; resend?: boolean } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: "invalid JSON body" }, 400); }
    const ctx = seatContext(c, body.session);
    if ("error" in ctx) return c.json({ error: ctx.error }, "notFound" in ctx ? 404 : 400);
    const store = c.get("settingsStore" as never) as SettingsStore | undefined;
    const catalogRoot = String(store?.resolveOne("skills.root").value ?? getDefaultOpenRigPath("skills"));
    const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
    const actor = transportSenderSession(c) ?? null;
    const db = c.get("db" as never) as Database.Database;
    // Discussion #5420: the skills the seat's spec declares today, resolved as a launch resolves them. When that can't be read,
    // the stored selection is applied as before, and the result says why.
    const today = await seatToday(c, ctx.seat);
    const result = await applySeatSkills({
      db, seat: ctx.seat, occupant: ctx.occupant, running: ctx.running, catalogRoot, resend: body.resend === true, ...(actor ? { actorSession: actor } : {}),
      bootstrapLine: store ? bootstrapLineChoice(store) : null,
      ...(today?.ok ? { today: today.selection } : today ? { todayUnavailable: today.reason } : {}),
      ...(typeof body.waitForIdleMs === "number" && body.waitForIdleMs > 0 ? { waitForIdleMs: body.waitForIdleMs } : {}),
      ...(transport ? { sender: { send: (session, text, opts) => transport.send(session, text, { ...opts, reason: "seat skill list", actorSession: actor ?? undefined }) } } : {}),
    });
    return c.json({ ...result, ...(today && !today.ok ? { todayUnavailable: today.reason } : {}) }, result.disk.ok ? 200 : 409);
  });

  /** Every seat that keeps its skills in its own storage, by its latest session, with its skills' four states; undefined on a
   *  daemon without the database or the seat resolution. A seat that can't be read is skipped, never failed. */
  const auditSeats = async (c: Context) => {
    const db = c.get("db" as never) as Database.Database | undefined;
    const pod = c.get("podInstantiator" as never) as SeatSkillSelector | undefined;
    if (!db || !pod?.seatSkillSelection) return undefined;
    const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
    // A node's latest session is its newest by insertion order (rowid), the registry's own rule: created_at follows the wall
    // clock, which can step back between two registrations.
    const nodes = db.prepare(`SELECT n.id AS nodeId, (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.rowid DESC LIMIT 1) AS session
      FROM nodes n WHERE n.runtime IN ('claude-code', 'codex', 'omp-tui') ORDER BY n.rig_id, n.logical_id`).all() as Array<{ nodeId: string; session: string | null }>;
    const seats: Array<{ session: string; runtime: string; comparison: NonNullable<ReturnType<typeof inspectSeatSkills>["comparison"]> }> = [];
    for (const node of nodes) {
      if (!node.session || !seatSkillPathsForNode(db, node.nodeId)) continue;
      const resolved = resolveSeat(db, node.session);
      if (!resolved.ok || resolved.seat.nodeId !== node.nodeId) continue;
      const occupant = registry?.currentOccupantTenure(node.nodeId)?.generationUuid ?? null;
      const inspection = inspectSeatSkills(resolved.seat, occupant, db, null, compareWith(await seatToday(c, resolved.seat)), seatRunning(db, node.nodeId));
      if (inspection.comparison) seats.push({ session: node.session, runtime: resolved.seat.runtime, comparison: inspection.comparison });
    }
    return seats;
  };

  router.get("/audit", async (c) => {
    const service = getService(c);
    if (!service) return c.json({ ok: false, error: "skill_library_unavailable" }, 503);

    const { discoverSkillsWithProvenance } = await import("../domain/skill-discovery.js");
    const { auditSkills, listBundledSkillSources } = await import("../domain/skill-audit.js");
    const { getDefaultOpenRigPath } = await import("../openrig-compat.js");

    const homedir = c.get("homedir" as never) as string | undefined ?? process.env.HOME ?? "/tmp";
    const cwd = c.get("cwd" as never) as string | undefined ?? process.cwd();
    // The installed plugins the daemon projects bundled skills from (startup's userPluginsDir).
    const pluginsDir = c.get("pluginsDir" as never) as string | undefined ?? getDefaultOpenRigPath("plugins");
    const mirrorRepoRoot = c.get("mirrorRepoRoot" as never) as string | undefined;

    // OPR.0.7.0.13: each Claude and Codex seat's own skills, audited per seat (seat output, never a source).
    const { listSeatSkillRoots } = await import("../domain/seat-skill-storage.js");
    const claudeResult = await discoverSkillsWithProvenance({ runtime: "claude-code", homedir, cwd, seatSkillRoots: listSeatSkillRoots() });
    const codexResult = await discoverSkillsWithProvenance({ runtime: "codex", homedir, cwd, seatSkillRoots: listSeatSkillRoots(undefined, "codex") });

    const seenPaths = new Set<string>();
    const allSkills: typeof claudeResult.skills = [];
    for (const s of claudeResult.skills) {
      seenPaths.add(s.path);
      allSkills.push(s);
    }
    for (const s of codexResult.skills) {
      if (!seenPaths.has(s.path)) {
        seenPaths.add(s.path);
        allSkills.push(s);
      }
    }

    let mirrorDrift: { stale: boolean; changes: string[] } | undefined;
    let mirrorDriftError: string | undefined;
    let mirrorDriftSkipped: string | undefined;
    try {
      const { checkMirrorDriftSafe } = await import("../domain/skill-mirror-drift.js");
      const driftResult = await checkMirrorDriftSafe(mirrorRepoRoot);
      if (!driftResult.ok) {
        mirrorDriftError = driftResult.reason;
      } else if (driftResult.skipped) {
        mirrorDriftSkipped = driftResult.reason;
      } else {
        mirrorDrift = { stale: driftResult.stale, changes: driftResult.changes };
      }
    } catch (err) {
      mirrorDriftError = `Mirror drift check unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }

    const auditResult = auditSkills(allSkills, { mirrorDrift, bundledSources: listBundledSkillSources(pluginsDir) });
    const totalFindings = auditResult.entries.filter((e) => !e.shadowed).reduce((sum, e) => sum + e.findings.length, 0)
      + auditResult.mirrorDriftFindings.length;
    const rejected = [...claudeResult.rejected, ...codexResult.rejected];
    // Discussion #5420: each seat whose skills OpenRig keeps, compared with what its spec declares today, the same comparison
    // `rig skill loadout --seat` shows. Reported apart from the findings: the audit's result and exit code are as before.
    const seats = await auditSeats(c);

    return c.json({ ok: true, entries: auditResult.entries, mirrorDriftFindings: auditResult.mirrorDriftFindings, mirrorDriftError, mirrorDriftSkipped, totalFindings, rejected,
      ...(seats ? { seats } : {}) });
  });

  return router;
}
