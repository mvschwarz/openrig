import { Hono } from "hono";
import { attestationLineage, type AttestationLineage } from "../domain/scope/attestation-lineage.generated.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as YAML from "yaml";
import {
  type AuditFinding,
  classifyScopeItem,
  deriveMissionDependencyGraph,
  type MissionDependencyGraph,
  type ScopeAuditResult,
  SLICE_DIRECTORY_NAME,
} from "../domain/scope/scope-audit.js";
import type { SliceIndexer } from "../domain/slices/slice-indexer.js";
import { NOTES_FILE_PRECEDENCE, resolveNodeFile, resolveNotesFile } from "../domain/scope/node-file.js";
import { isPathInsideRoot } from "../domain/cwd-resolution.js";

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

function readNodeFrontmatter(dir: string): Record<string, unknown> {
  const nodeFile = resolveNodeFile(dir);
  if (!nodeFile) return {};
  try {
    const raw = extractFrontmatterRaw(fs.readFileSync(nodeFile, "utf-8"));
    if (raw === null) return {};
    const parsed = YAML.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function nodeId(frontmatter: Record<string, unknown>): string | null {
  const value = frontmatter.id ?? frontmatter.dotId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Daemon-side filesystem reader for the shared pure graph derivation. The
 * graph is advisory: malformed or stale data becomes an advisory and never
 * changes the audit status or prevents a response. */
function buildAuditDependencyGraph(missionName: string, missionDir: string): MissionDependencyGraph {
  const missionFrontmatter = readNodeFrontmatter(missionDir);
  const slices: Array<{
    id: string | null;
    name: string;
    dependsOn: unknown;
    active: boolean;
    ordinal: number;
  }> = [];

  for (const bucket of ["slices", "closed"] as const) {
    const root = path.join(missionDir, bucket);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = /^(\d+)-(.+)$/.exec(entry.name);
      if (!match) continue;
      const frontmatter = readNodeFrontmatter(path.join(root, entry.name));
      const status = typeof frontmatter.status === "string" ? frontmatter.status.toLowerCase() : "";
      const stage = typeof frontmatter.stage === "string" ? frontmatter.stage.toLowerCase() : "";
      const isExitedOrDelivered = status === "done"
        || status.startsWith("shipped")
        || status.startsWith("closed")
        || stage === "superseded"
        || stage === "retired";
      slices.push({
        id: nodeId(frontmatter),
        name: entry.name,
        dependsOn: frontmatter.depends_on,
        active: bucket === "slices" && !isExitedOrDelivered,
        ordinal: Number(match[1]),
      });
    }
  }
  slices.sort((a, b) => a.ordinal - b.ordinal || a.name.localeCompare(b.name));

  return deriveMissionDependencyGraph({
    mission: {
      id: nodeId(missionFrontmatter),
      name: missionName,
      dependsOn: missionFrontmatter.depends_on,
    },
    slices,
  });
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


/**
 * Advisory-only: a work node carrying BOTH authored files. The daemon twin of the CLI finding of the
 * same name — same contract, separate code, because the daemon cannot import packages/cli.
 *
 * SPEC.md wins and nothing blocks. The point is that a shadowed README.md is invisible otherwise,
 * and any surface still reading the legacy name is reading the OTHER file.
 */
function shadowedNodeFileFinding(dir: string, level: "mission" | "slice"): AuditFinding | null {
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
 * Twin of the CLI's finding of the same name.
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
 * Twin of the CLI's finding of the same name.
 */
function sharedSliceIdFindings(missionDir: string): AuditFinding[] {
  const refsById = new Map<string, string[]>();
  for (const bucket of ["slices", "closed"] as const) {
    const root = path.join(missionDir, bucket);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^(\d+)-(.+)$/.test(entry.name)) continue;
      const id = nodeId(readNodeFrontmatter(path.join(root, entry.name)));
      if (id) refsById.set(id, [...(refsById.get(id) ?? []), `${bucket}/${entry.name}`]);
    }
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

export function scopeAuditRoutes(): Hono {
  const app = new Hono();

  app.get("/", (c) => {
    const indexer = c.get("sliceIndexer" as never) as SliceIndexer | undefined;
    if (!indexer) {
      return c.json({ error: "slices_indexer_unavailable" }, 503);
    }
    if (!indexer.isReady()) {
      return c.json({ error: "slices_root_not_configured" }, 503);
    }

    const missionName = c.req.query("mission");
    if (!missionName) {
      return c.json({ error: "missing_mission_param", hint: "Pass ?mission=<name>" }, 400);
    }

    const missionsRoot = indexer.slicesRoot;
    const missionDir = path.join(missionsRoot, missionName);
    // Content-surfaces discipline (parity with scope-approve.ts): the joined
    // mission target must stay INSIDE the slices root. This is a lexical,
    // separator-safe containment check: a name that leaves the root (`..`,
    // `../outside`) is reported as not found, never read. An absolute or
    // dot-prefixed name keeps today's meaning — `path.join` keeps it under the
    // root — and a root that is itself `/` or a drive root is not over-refused.
    if (!isPathInsideRoot(missionDir, missionsRoot)) {
      return c.json({ error: "mission_not_found", mission: missionName }, 404);
    }
    if (!fs.existsSync(missionDir)) {
      return c.json({ error: "mission_not_found", mission: missionName }, 404);
    }

    // ONE audit request is ONE composite operation: the
    // per-slice indexer.get() walk below shares ONE membership batch
    // (pre-scope: each uncached get built its own 2-scan batch — 2N total
    // queue scans, 80 at 40 slices). Handler body is fully synchronous.
    return indexer.withMembershipBatch(() => {
      const missionReadme = resolveNodeFile(missionDir) ?? path.join(missionDir, "SPEC.md");
      const missionProgress = path.join(missionDir, "PROGRESS.md");
      const missionNotesResolution = resolveNotesFile(missionDir);
      const missionNotesPath = missionNotesResolution?.path
        ?? path.join(missionDir, NOTES_FILE_PRECEDENCE[0]);
      const missionReadmeExists = fs.existsSync(missionReadme);
      const missionProgressExists = fs.existsSync(missionProgress);
      const graph = buildAuditDependencyGraph(missionName, missionDir);

      let missionResult: ScopeAuditResult;
      if (!missionReadmeExists && missionProgressExists) {
        missionResult = {
          railStatus: "malformed",
          findings: [{
            kind: "orphan_progress",
            severity: "high",
            path: missionDir,
            message: "PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)",
            remediation: "Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md",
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

      const slicesDir = path.join(missionDir, "slices");
      const missionShadow = shadowedNodeFileFinding(missionDir, "mission");
      if (missionShadow) missionResult.findings.push(missionShadow);
      missionResult.findings.push(...sharedSliceIdFindings(missionDir));

      const sliceResults: Array<{ name: string; result: ScopeAuditResult; attestations?: AttestationLineage }> = [];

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
                  railStatus: "malformed",
                  findings: [{
                    kind: "orphan_progress",
                    severity: "high",
                    path: sliceDir,
                    message: "PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)",
                    remediation: "Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md",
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
          const indexedSlice = indexer.get(entry);

          const proofArtifacts = listProofArtifactsForAudit(proofDir);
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
            proofDirHasEntries: directoryHasEntries(proofDir) || (proofArtifacts?.length ?? 0) > 0,
            hasProofPacket: indexedSlice?.proofPacket !== null && indexedSlice?.proofPacket !== undefined,
            sliceStatus: indexedSlice?.rawStatus ?? null,
            // OPR.0.4.4.19 FR-10 backstop inputs (parity with the CLI builder).
            proofArtifacts,
            implementationPrdExists: fs.existsSync(path.join(sliceDir, "IMPLEMENTATION-PRD.md")),
            // OPR.0.4.4.23 convention-section advisory inputs (parity with the CLI builder).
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
              remediation: "Rename to NN-slug format or move out of slices/",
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
        ...missionResult.findings,
        ...sliceResults.flatMap((s) => s.result.findings),
      ];
      const hardFindings = allFindings.filter((f) => f.severity === "high");

      return c.json({
        ok: hardFindings.length === 0,
        mission: {
          name: missionName,
          railStatus: missionResult.railStatus,
          frontmatterError: missionResult.frontmatterError,
          findings: missionResult.findings,
        },
        slices: sliceResults.map((s) => ({
          name: s.name,
          railStatus: s.result.railStatus,
          frontmatterError: s.result.frontmatterError,
          findings: s.result.findings,
          // OPR.0.5.0.18 — amendment lineage (present only when re-stamped).
          ...(s.attestations ? { attestations: s.attestations } : {}),
        })),
        graph,
        totalFindings: allFindings.length,
      });
    });
  });

  return app;
}
