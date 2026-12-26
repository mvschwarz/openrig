// UI Enhancement Pack v0 + Operator Surface Reconciliation v0 — file browser routes.
//
// Endpoints (item 3 + item 4):
//   GET  /api/files/roots                          allowlist root list
//   GET  /api/files/list?root=<name>&path=<rel>    directory entries
//   GET  /api/files/read?root=<name>&path=<rel>    file content + metadata
//   GET  /api/files/asset?root=<name>&path=<rel>   raw bytes for embedded images
//   GET  /api/files/versions?root=<name>&path=<rel> a file's saved versions
//   POST /api/files/write                          atomic write (item 4)
//
// A file inside a folder this machine's Studio serves (the `files.studio_socket` setting names its Files service, and its
// roots answer lists the folder) is saved and versioned by Studio, whichever allowlist root reaches it: write, versions
// and read?rev go to Studio Files, so history lives in one place and each save is a version under the person who made
// it. A root that is itself a Studio folder uses Studio's contract, and Studio's status and body come back unchanged;
// any other root keeps Core's contract (request fields, conflict check, answer shape) even for a file Studio saves.
// Every other file keeps Core's own atomic write; it has no versions ({ store: null }) and a read with a rev is refused
// as not versioned. If Studio Files is configured but doesn't answer, a save of a file that might be Studio's fails and
// says so: it never falls back to Core's own write. Studio's last good roots answer still tells an ordinary file from
// Studio's, so ordinary files keep saving; before Studio's first answer, every save fails. Reads, lists and raw bytes
// stay Core's.
//
// Operator Surface Reconciliation v0 item 5: GET /read caps returned
// content at FILE_READ_TRUNCATION_BYTES (1 MB; PRD § Item 5;
// dashboard precedent). Response includes `truncated`, `truncatedAtBytes`,
// `totalBytes` so the UI can render a truncation marker. The hash is
// still computed over the FULL file content so atomic-write conflict
// detection stays honest even when the read was truncated.
//
// Route-order discipline (per Phase A R1 SSE lesson): all routes are
// literal — no `/:param` catchalls — so order doesn't matter for
// shadowing. Kept sequential for readability.

import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { BY_HEADER, resolveActorWithDeferral, resolveRecordedProvenance } from "./require-sender-identity.js";
import {
  resolveAllowedDirectory,
  resolveAllowedFile,
  resolveAllowedPath,
  FilePathSafetyError,
  type AllowlistRoot,
} from "../domain/files/path-safety.js";
import {
  WriteConflictError,
  FileWriteError,
  sha256Hex,
  type FileWriteService,
} from "../domain/files/file-write-service.js";
import {
  STUDIO_FILES_READ_TIMEOUT_MS,
  STUDIO_FILES_WRITE_TIMEOUT_MS,
  personFromBy,
  studioFileOf,
  studioServedRoot,
  type StudioFilesAnswer,
  type StudioFilesClient,
  type StudioFilesFailure,
} from "../domain/files/studio-files.js";

export interface FilesRoutesDeps {
  /** Allowlist resolved at startup; empty array = no roots configured. */
  allowlist: AllowlistRoot[];
  /** Atomic-write service; absent → POST /write returns 503 unconfigured. */
  writeService: FileWriteService | null;
  /** This machine's Studio Files service (`files.studio_socket`); null when unset: every root is Core's own. */
  studioFiles: StudioFilesClient | null;
}

/** Where a file is saved and versioned, decided by the file itself: a file inside one of Studio's folders is Studio's,
 *  whichever allowlist root reached it. `contract` is the request and answer shape the root's clients use: "studio" when
 *  the root is itself a Studio folder (roots says studioFiles: true), "core" for any other root, whose clients keep Core's
 *  contract even for a file Studio saves. `unavailable`: Studio Files is configured but isn't answering, and the file is
 *  Studio's by its last answer, or Studio hasn't answered since this daemon started. */
type SaveTarget =
  | { kind: "core" }
  | { kind: "studio"; file: string; absolutePath: string; contract: "studio" | "core" }
  | { kind: "unavailable"; detail: string };

/** Statuses a Response may not carry a body with. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** Operator Surface Reconciliation v0 item 5: file-read truncation
 *  cap. PRD § Item 5 picks 1 MB. The dashboard
 *  precedent was 200 KB; the v0 ceiling is 1 MB so the operator can
 *  read most workspace canon files in full. */
export { FILE_READ_TRUNCATION_BYTES } from "../domain/files/file-read.js";
import { readAllowedFile } from "../domain/files/file-read.js";

export function filesRoutes(): Hono {
  const app = new Hono();

  function getDeps(c: { get: (key: string) => unknown }): FilesRoutesDeps | null {
    const allowlist = c.get("filesAllowlist" as never) as AllowlistRoot[] | undefined;
    const writeService = c.get("fileWriteService" as never) as FileWriteService | null | undefined;
    const studioFiles = c.get("studioFiles" as never) as StudioFilesClient | null | undefined;
    if (!allowlist) return null;
    return { allowlist, writeService: writeService ?? null, studioFiles: studioFiles ?? null };
  }

  /** Core's path checks first (an unknown root, `..`, an absolute path or a symlink escape throws FilePathSafetyError),
   *  then Studio's answer on whether the resolved file is in one of its folders, however the root reached it (a parent
   *  root, a root nested inside a Studio folder). The path Studio gets is inside its own spelling of that folder. */
  async function saveTarget(deps: FilesRoutesDeps, rootName: string, relativePath: string): Promise<SaveTarget> {
    const file = resolveAllowedPath(deps.allowlist, rootName, relativePath);
    if (!deps.studioFiles) return { kind: "core" };
    const studio = await deps.studioFiles.knownRoots();
    if (!studio.ok) return { kind: "unavailable", detail: studio.detail };
    const served = studioFileOf(file, studio);
    if (!served) return { kind: "core" };
    if (studio.stale !== null) return { kind: "unavailable", detail: studio.stale };
    const contract = studioServedRoot(deps.allowlist.find((r) => r.name === rootName)!, studio) ? "studio" : "core";
    return { kind: "studio", file, absolutePath: served.absolutePath, contract };
  }

  /** Studio Files answered: its status, type and body, unchanged (its 409 conflict and 404 gone included). */
  function studioAnswer(answer: StudioFilesAnswer): Response {
    return new Response(NULL_BODY_STATUSES.has(answer.status) ? null : new Uint8Array(answer.body),
      { status: answer.status, headers: { "Content-Type": answer.contentType } });
  }

  /** Studio Files didn't answer. A save that may have reached it is indeterminate, never "not saved". */
  function studioFailure(c: Context, deps: FilesRoutesDeps, verb: "save" | "read", failure: Pick<StudioFilesFailure, "outcome" | "detail">): Response {
    const socket = deps.studioFiles?.socketPath ?? null;
    if (verb === "save" && failure.outcome === "indeterminate") {
      return c.json({ error: "studio_files_indeterminate", outcome: "indeterminate", socket, detail: failure.detail,
        message: "The save reached this machine's Studio Files service but no answer came back, so whether it was saved is unknown. Read the file again before saving again." }, 502);
    }
    return c.json({ error: "studio_files_unavailable", outcome: failure.outcome, socket, detail: failure.detail,
      message: verb === "save"
        ? "This machine's Studio Files service didn't answer, so nothing was saved: a root Studio keeps is saved only through Studio, so its history stays whole. Start Studio, or check the files.studio_socket setting."
        : "This machine's Studio Files service didn't answer. Start Studio, or check the files.studio_socket setting." }, 503);
  }

  function pathSafetyErrorResponse(c: { json: (body: unknown, status?: number) => Response }, err: FilePathSafetyError): Response {
    const status =
      err.code === "root_unknown" ? 400
      : err.code === "path_invalid" || err.code === "path_escape" ? 400
      : err.code === "stat_failed" ? 404
      : err.code === "not_a_file" || err.code === "not_a_directory" ? 400
      : 500;
    return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
  }

  app.get("/roots", async (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    if (deps.allowlist.length === 0) {
      return c.json({
        roots: [],
        hint: "No allowlist roots configured. Set OPENRIG_FILES_ALLOWLIST=name1:/abs/path,name2:/abs/path and restart the daemon.",
      });
    }
    // Per root: `writes` (every root takes saves); `studioFiles` (Studio saves it, so a client uses Studio's write
    // contract: baseMtime, no content hash); `versioned` (Studio keeps it in history). null is unknown: Studio Files
    // hasn't answered since this daemon started, or its answer doesn't list what it versions. While Studio isn't
    // answering, its last good answer still says which roots are its own, and `studioFilesUnavailable` says why.
    const studio = deps.studioFiles ? await deps.studioFiles.knownRoots() : null;
    return c.json({
      roots: deps.allowlist.map((r) => {
        const base = { name: r.name, path: r.canonicalPath, writes: true };
        if (!studio) return { ...base, studioFiles: false, versioned: false };
        if (!studio.ok) return { ...base, studioFiles: null, versioned: null };
        const served = studioServedRoot(r, studio);
        return { ...base, studioFiles: served !== null, versioned: served ? served.versioned : false };
      }),
      ...(studio && !studio.ok ? { studioFilesUnavailable: studio.detail } : {}),
      ...(studio?.ok && studio.stale !== null ? { studioFilesUnavailable: studio.stale } : {}),
    });
  });

  app.get("/list", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName) return c.json({ error: "root_required" }, 400);
    try {
      const resolved = resolveAllowedDirectory(deps.allowlist, rootName, relativePath);
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      return c.json({
        root: rootName,
        path: relativePath,
        entries: entries
          .map((entry) => {
            // Skip dotfiles by default unless they're inside an
            // allowlisted root that's a dot-directory itself (e.g.,
            // operator allowlists ~/.openrig — the operator clearly
            // wants to inspect dotfiles in that case). Implementation:
            // include dotfiles always at v0; the operator has already
            // expressed inspection intent by allowlisting the root.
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

  app.get("/read", async (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName || !relativePath) return c.json({ error: "root_and_path_required" }, 400);
    const rev = c.req.query("rev");
    try {
      if (rev) {
        // An earlier version: Studio's history has it, for a root Studio keeps.
        const target = await saveTarget(deps, rootName, relativePath);
        if (target.kind === "unavailable") return studioFailure(c, deps, "read", { outcome: "not_sent", detail: target.detail });
        if (target.kind === "core") {
          return c.json({ error: "not_versioned", root: rootName, path: relativePath,
            message: `Root '${rootName}' isn't kept in Studio's history on this machine, so it has no earlier versions to read.` }, 400);
        }
        const answer = await deps.studioFiles!.request("GET", `/api/files/read?${new URLSearchParams({ path: target.absolutePath, rev })}`,
          { timeoutMs: STUDIO_FILES_READ_TIMEOUT_MS });
        return answer.ok ? studioAnswer(answer) : studioFailure(c, deps, "read", answer);
      }
      return c.json(readAllowedFile(deps.allowlist, rootName, relativePath));
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "read_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/versions", async (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName || !relativePath) return c.json({ error: "root_and_path_required" }, 400);
    try {
      const target = await saveTarget(deps, rootName, relativePath);
      if (target.kind === "unavailable") return studioFailure(c, deps, "read", { outcome: "not_sent", detail: target.detail });
      // Core keeps no versions of its own roots.
      if (target.kind === "core") return c.json({ store: null, versions: [] });
      const answer = await deps.studioFiles!.request("GET", `/api/files/versions?${new URLSearchParams({ path: target.absolutePath })}`,
        { timeoutMs: STUDIO_FILES_READ_TIMEOUT_MS });
      return answer.ok ? studioAnswer(answer) : studioFailure(c, deps, "read", answer);
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "versions_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/asset", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName || !relativePath) return c.json({ error: "root_and_path_required" }, 400);
    // The opened file, until a stream takes it (and closes it); anything that ends the answer before then closes it here.
    let fd: number | null = null;
    const done = <T>(answer: T): T => { if (fd !== null) { fs.closeSync(fd); fd = null; } return answer; };
    const handOver = (): number => { const owned = fd!; fd = null; return owned; };
    try {
      const resolved = resolveAllowedFile(deps.allowlist, rootName, relativePath);
      // The file is opened once, and its size and bytes come from that opened file, so the answer's length and range describe
      // the bytes it sends even if the path changes after the check. A HEAD opens nothing.
      const head = c.req.method === "HEAD";
      if (!head) fd = fs.openSync(resolved, "r");
      const stat = fd === null ? fs.statSync(resolved) : fs.fstatSync(fd);
      // Not a file (a folder named as one): refused as a whole read of it was, before any answer is chosen.
      if (!stat.isFile()) throw new Error(`${relativePath} is not a file`);
      const size = stat.size;
      // A request already abandoned (the client left while this was being worked out) gets its answer with no body: nobody
      // is there to read it, so the file is closed now rather than handed to a stream.
      if (c.req.raw.signal.aborted) done(null);
      let contentType = inferContentType(resolved);
      // OPR.0.4.4.20 FR-11: .html renders as text/html ONLY under the explicit
      // ?render=1 opt-in (text/plain stays the default for every other read).
      // Explicit HTML previews and direct SVG previews may run scripts in the
      // daemon origin; ordinary HTML reads stay text/plain.
      if (c.req.query("render") === "1" && path.extname(resolved).toLowerCase() === ".html") {
        contentType = "text/html; charset=utf-8";
      }

      // OPR.0.4.4.20 FR-5: byte-range support on THIS route only (iOS Safari
      // requires 206 + Accept-Ranges for media playback; 200-with-whole-file
      // is the documented iOS failure mode). Single-range form only.
      const rangeHeader = c.req.header("Range");
      if (rangeHeader) {
        const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
        const start = m && m[1] !== "" ? Number(m[1]) : m && m[2] !== "" ? Math.max(0, size - Number(m[2])) : NaN;
        const end = m && m[1] !== "" && m[2] !== "" ? Number(m[2]) : size - 1;
        if (!m || Number.isNaN(start) || start < 0 || start >= size || end < start) {
          return done(new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" },
          }));
        }
        const boundedEnd = Math.min(end, size - 1);
        const length = boundedEnd - start + 1;
        // A HEAD gets these headers with no body, so no file is opened for a body nobody reads.
        return new Response(fd === null ? null : fileStream(handOver(), start, boundedEnd, c.req.raw.signal), {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Range": `bytes ${start}-${boundedEnd}/${size}`,
            "Content-Length": String(length),
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=300",
          },
        });
      }

      if (size === 0) done(null);
      return new Response(fd === null ? (head || size > 0 ? null : new Uint8Array(0)) : fileStream(handOver(), 0, size - 1, c.req.raw.signal), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(size),
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=300",
        },
      });
    } catch (err) {
      done(null);
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "asset_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/write", async (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    if (!deps.writeService) {
      return c.json({
        error: "file_write_service_unavailable",
        hint: "OPENRIG_FILES_ALLOWLIST is empty or unset; configure at least one root and restart.",
      }, 503);
    }
    const body = await c.req.json<{
      root?: string;
      path?: string;
      content?: string;
      expectedMtime?: string;
      expectedContentHash?: string;
      /** Studio's write contract: the file's mtime from its last read, in ms (a root Studio serves). */
      baseMtime?: number;
      actor?: string;
    }>().catch(() => ({} as never));
    if (!body.root) return c.json({ error: "root_required" }, 400);
    if (!body.path) return c.json({ error: "path_required" }, 400);
    if (typeof body.content !== "string") return c.json({ error: "content_required" }, 400);
    // The person a Studio names (x-openrig-by) is a claim, and is the actor on the record only when nothing else names one.
    const by = c.req.header(BY_HEADER);
    const bodyClaim = (typeof body.actor === "string" ? body.actor.trim() : "") || personFromBy(by) || undefined;
    if (deps.studioFiles) {
      let target: SaveTarget;
      try {
        target = await saveTarget(deps, body.root, body.path);
      } catch (err) {
        if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
        throw err;
      }
      // Studio isn't answering and this root is (or may be) Studio's: never save around Studio's history.
      if (target.kind === "unavailable") return studioFailure(c, deps, "save", { outcome: "not_sent", detail: target.detail });
      if (target.kind === "studio") {
        let baseMtime: number | undefined;
        // A root whose clients use Core's contract (a parent root, or a root inside a Studio folder) keeps it for a file
        // Studio saves: Core's request fields, Core's conflict check (mtime and content hash), and Core's answer shape.
        let prevLength: number | null = null;
        if (target.contract === "core") {
          if (!body.expectedMtime) return c.json({ error: "expectedMtime_required" }, 400);
          if (!body.expectedContentHash) return c.json({ error: "expectedContentHash_required" }, 400);
          let stat: fs.Stats;
          let current: Buffer;
          try {
            stat = fs.statSync(target.file);
            current = fs.readFileSync(target.file);
          } catch (err) {
            return c.json({ error: "stat_failed", message: `failed to read '${target.file}' for conflict detection: ${err instanceof Error ? err.message : String(err)}` }, 500);
          }
          const currentMtime = stat.mtime.toISOString();
          const currentContentHash = sha256Hex(current);
          if (currentMtime !== body.expectedMtime || currentContentHash !== body.expectedContentHash) {
            return c.json({ error: "write_conflict", message: "file changed externally; refresh required before writing", currentMtime, currentContentHash }, 409);
          }
          baseMtime = stat.mtimeMs;
          prevLength = current.byteLength;
        } else {
          baseMtime = typeof body.baseMtime === "number" ? body.baseMtime
            : typeof body.expectedMtime === "string" ? Date.parse(body.expectedMtime) : undefined;
          if (baseMtime === undefined) {
            return c.json({ error: "baseMtime_required",
              message: "A save needs the file's mtime from its last read: baseMtime (ms) or expectedMtime (ISO)." }, 400);
          }
          if (!Number.isFinite(baseMtime)) {
            return c.json({ error: "baseMtime_invalid", message: "baseMtime must be a number of ms, or expectedMtime an ISO time." }, 400);
          }
        }
        const identity = resolveActorWithDeferral(c, { verb: "files write", bodyClaim });
        if (!identity.ok) return identity.response;
        const answer = await deps.studioFiles.request("POST", "/api/files/write", {
          body: { path: target.absolutePath, content: body.content, baseMtime },
          headers: by !== undefined ? { [BY_HEADER]: by } : {},
          timeoutMs: STUDIO_FILES_WRITE_TIMEOUT_MS,
        });
        if (!answer.ok) return studioFailure(c, deps, "save", answer);
        let saved: { mtime?: unknown; rev?: unknown; content?: unknown } = {};
        try { saved = (JSON.parse(answer.body.toString("utf8")) ?? {}) as typeof saved; } catch { /* the answer passes on as it came */ }
        const isoMtime = (m: unknown): string | null => typeof m === "number" && Number.isFinite(m) ? new Date(m).toISOString()
          : typeof m === "string" ? m : null;
        if (answer.status >= 200 && answer.status < 300) {
          try {
            deps.writeService.recordDelegatedWrite({
              actor: identity.session,
              identity_provenance: resolveRecordedProvenance(c, identity),
              // The person Studio named: passed to Studio as it came, recorded here as a claim Core can't verify.
              by: by === undefined ? null : by.slice(0, 512),
              by_provenance: by === undefined ? null : "claimed:v1",
              via: "studio-files",
              root: body.root,
              path: body.path,
              absolutePath: target.absolutePath,
              newMtime: isoMtime(saved.mtime),
              rev: typeof saved.rev === "string" ? saved.rev : null,
            });
          } catch (err) {
            console.warn(`[files] saved through Studio Files, but the audit row couldn't be written: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (target.contract === "core") {
            let newMtime = isoMtime(saved.mtime);
            if (newMtime === null) try { newMtime = fs.statSync(target.file).mtime.toISOString(); } catch { /* left null */ }
            return c.json({ root: body.root, path: body.path, absolutePath: target.file, newMtime, newContentHash: sha256Hex(body.content),
              byteCountDelta: Buffer.byteLength(body.content, "utf8") - (prevLength ?? 0) });
          }
        }
        // Studio's conflict in Core's shape for Core's contract; any other answer passes on as Studio gave it.
        if (target.contract === "core" && answer.status === 409 && typeof saved.content === "string") {
          return c.json({ error: "write_conflict", message: "file changed externally; refresh required before writing",
            currentMtime: isoMtime((saved as { mtime?: unknown }).mtime), currentContentHash: sha256Hex(saved.content) }, 409);
        }
        return studioAnswer(answer);
      }
    }
    if (!body.expectedMtime) return c.json({ error: "expectedMtime_required" }, 400);
    if (!body.expectedContentHash) return c.json({ error: "expectedContentHash_required" }, 400);
    // P21 I5: files write is a founder-visible surface — the transport header rules when present
    // (transport:v1); when absent (the browser UI path) the body actor is recorded CLAIMED-era
    // (identity_provenance null) rather than refused — the named deferral (owner=dev50, d00c468d).
    const identity = resolveActorWithDeferral(c, { verb: "files write", bodyClaim });
    if (!identity.ok) return identity.response;
    try {
      const result = deps.writeService.writeAtomic({
        rootName: body.root,
        path: body.path,
        content: body.content,
        expectedMtime: body.expectedMtime,
        expectedContentHash: body.expectedContentHash,
        actor: identity.session,
        // The sole decider: a save relayed from another machine records relay:v1 or claimed:v1, never this hop's transport:v1.
        identityProvenance: resolveRecordedProvenance(c, identity),
      });
      return c.json({
        root: body.root,
        path: body.path,
        absolutePath: result.absolutePath,
        newMtime: result.newMtime,
        newContentHash: result.newContentHash,
        byteCountDelta: result.byteCountDelta,
      });
    } catch (err) {
      if (err instanceof WriteConflictError) {
        return c.json({
          error: "write_conflict",
          message: err.message,
          currentMtime: err.currentMtime,
          currentContentHash: err.currentContentHash,
        }, 409);
      }
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      if (err instanceof FileWriteError) {
        return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, 500);
      }
      return c.json({ error: "write_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  return app;
}

function inferContentType(absPath: string): string {
  const ext = path.extname(absPath).toLowerCase();
  switch (ext) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".svg": return "image/svg+xml";
    case ".mp4": return "video/mp4";
    case ".webm": return "video/webm";
    case ".pdf": return "application/pdf";
    case ".md":
    case ".txt":
    case ".log": return "text/plain; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".yaml":
    case ".yml": return "text/yaml; charset=utf-8";
    case ".js":
    case ".ts":
    case ".tsx":
    case ".jsx":
    case ".css":
    case ".html": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}

// Re-export for the route-order discipline test in workflow-routes.
export { resolveAllowedPath };

/** An opened file's bytes from `start` to `end` (inclusive), read as the reader takes them, never whole into memory: a large
 *  recording's range is served in pieces. The stream owns the file and closes it at its end or when the request is abandoned
 *  (its signal), so no file stays open for a body nobody reads. */
function fileStream(fd: number, start: number, end: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  const stream = fs.createReadStream("", { fd, start, end, signal });
  stream.on("error", () => { /* an abort or a read error ends the body; the reader sees it end */ });
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}
