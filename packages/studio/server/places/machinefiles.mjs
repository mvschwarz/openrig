// @ts-check
// A paired machine's shared folders, used from the home Studio through home's Core and its host link to that machine's Core, the same as
// this machine's own folders: read, save, versions, earlier versions and the bytes. The machine decides what it shares: its own Core's
// OPENRIG_FILES_ALLOWLIST and path checks answer each call. A folder that machine's own Studio keeps in Git (studioFiles) is saved and
// versioned by that Studio's Files there, so a save from here is one version by the person who made it, as it is on that machine.
//   GET /<machine>/roots                 -> { roots: [{ id: "m:<machine>:<name>", name, writes?, versioned? }] } | { ok: false, none: true, why }
//   GET /<machine>/tree?root=&path=      -> { entries: [{ name, dir, size, changed }] }
//   GET /<machine>/read?root=&path=[&rev=] -> { text, truncated, mtime?, rev? } | { ok: false, status: 415 } (binary)
//   GET /<machine>/versions?root=&path=  -> { store: "git", versions: [{ rev, at, by, note }] } | { versions: [] }
//   GET /<machine>/raw?root=&path=       -> the bytes (Range kept)
//   POST /<machine>/write { root, path, content, baseMtime } (by: who, from this Studio's sign-in) -> the local Files write's answers
//   GET /<machine>/resolve?target=<an absolute path on that machine>[&entry=1] -> { ok: true, file: { root, path }, dir? } | { ok: false }
//     (the shared folder that holds it, the most specific, and its path there: how a path an agent there wrote becomes a link here; the
//     path is read as home's Files reads one, reference-name.mjs, and a folder answers only when entry=1 asks for one, as home's does)
// Failures in the Files page's own shapes: an older Core (its read-through refuses files) is "needs a newer OpenRig"; a machine Core can't
// reach is 503 with its name (the page offers Try again); the origin's own refusal (a path outside its folders) comes back as its status.
// Never sent to the page: the origin's absolute or resolved paths.
import machinesDefault from "./machines.mjs";
import { mirrorFile, localAnswer } from "./lib/mirror-files.mjs";
import { referenceName, withoutLine } from "../reference-name.mjs";

// An absolute path with "." and ".." folded and no trailing slash ("/" stays "/"): how a path an agent wrote is matched to a shared folder.
const absNorm = (/** @type {string} */ p) => { const out = []; for (const seg of p.split("/")) { if (!seg || seg === ".") continue; if (seg === "..") out.pop(); else out.push(seg); } return `/${out.join("/")}`; };
export const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GIT_REV = /^[0-9a-f]{40}$/, MAX_TEXT = 512 * 1024;
const OLDER_REVS = "Earlier versions aren't read across machines yet.";
const CHANGED = "It changed since you opened it, so nothing was saved.";
const GONE = "That file isn't there, so nothing was saved. Open it again.";
const MAYBE_SAVED = "It may have been saved. Open the file again to check before saving again.";
// A shared folder's name as its Core lists it: anything without ':' or control characters ("My Project", "_scratch").
export const ROOT = /^[^:\x00-\x1f\x7f]{1,120}$/;
export const MWORDS = Object.freeze({
  noneShared: (/** @type {string} */ m) => `${m} shares no folders. Its owner can share some with OPENRIG_FILES_ALLOWLIST on its OpenRig.`,
  older: (/** @type {string} */ m) => `${m}'s files need a newer OpenRig on this machine or on ${m}.`,
  unreachable: (/** @type {string} */ m) => `${m} couldn't be reached just now.`,
  refused: (/** @type {string} */ m) => `This Studio couldn't sign in to ${m}'s OpenRig just now.`,
  noFiles: (/** @type {string} */ m) => `${m}'s OpenRig doesn't share files.`,
  notHere: (/** @type {string} */ m) => `This file isn't available on ${m}.`,
  unknown: "That machine isn't connected to this Studio.",
  updateHere: (/** @type {string} */ m) => `This computer's OpenRig needs updating to save files on ${m}. Nothing was saved.`,
  studioDown: (/** @type {string} */ m) => `${m}'s Studio isn't answering just now, so nothing was saved. Try again in a moment.`,
  notSaved: (/** @type {string} */ m) => `${m} couldn't be reached to save it, so nothing was saved. Try again in a moment.`,
  folderReadOnly: (/** @type {string} */ m) => `${m} doesn't take changes in this folder.`,
  noWrites: (/** @type {string} */ m) => `${m}'s OpenRig doesn't take changes from here yet. It needs a newer OpenRig.`,
  tooSlow: (/** @type {string} */ m) => `This file took too long to come from ${m}. A film plays a part at a time; a whole download this big doesn't fit yet.`,
});

/** How much of another machine's file one long range asks for (a browser's video starts with bytes=0-; Safari's asks for the whole file):
 *  home Core's read-through reads the whole answer before passing it on, at well under 1 MB/s between machines, and gives up at 30 s, so a
 *  part of 2 MB comes in about 3-6 s and a film's first frame waits for one part. The 206 says which part came (that Core's own
 *  Content-Range, its end held to the file's size), so the player asks for the next part itself. */
export const RAW_CHUNK = 2 * 1024 * 1024;
/** A range as it goes to that machine: an open-ended one (bytes=N-, Chrome's), or a bounded one longer than one chunk (bytes=0-<size-1>,
 *  Safari's and an iPhone's), as one chunk from its start; a shorter bounded one and the last bytes (bytes=-N) as they came.
 *  @param {unknown} range */
const boundedRange = (range) => {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(range ?? "")); if (!m) return range;
  const start = Number(m[1]), end = m[2] === "" ? Infinity : Number(m[2]);
  return end - start + 1 > RAW_CHUNK ? `bytes=${start}-${start + RAW_CHUNK - 1}` : range;
};

/** A paired root id: m:<machine>:<root name>. @param {string} id */
export const machineRootOf = (id) => { const m = /^m:([^:]{1,64}):([^:]{1,120})$/.exec(String(id ?? "")); return m && HOST_ID.test(m[1]) && ROOT.test(m[2]) ? { machine: m[1], root: m[2] } : null; };
/** The forward's own failure class (Core read-through's 502 body). @param {any} r */
const failureOf = (r) => String(r?.body?.failureClass ?? "");
/** An origin or its authentication door's own 401, or Core's wrapped failure to sign in there. @param {any} r */
const refusedSignIn = (r) => r?.status === 401 || failureOf(r) === "auth-failed";
/** Core's refusal of the read-through itself (an older Core, before files crossed). @param {any} r */
const older = (r) => r?.status === 403 && /read_through/.test(String(r.body?.error ?? ""));
const unreachable = (/** @type {any} */ r) => !r || r.status === 0 || ((r.status === 502 || r.status === 504) && failureOf(r) !== "auth-failed");
/** What a failed read of a paired machine's files means, one classification for every reader (Files, Work, the files bridge):
 *  "unreachable" (no answer, or Core couldn't reach it), "older" (a Core on either side that doesn't carry files across), "refused" (this
 *  Studio's OpenRig couldn't sign in there), "none" (that OpenRig shares no files), else "answer" (the machine answered no: not there, or
 *  outside what it shares). @param {any} r */
export const readFailureOf = (r) => unreachable(r) ? "unreachable" : older(r) ? "older" : refusedSignIn(r) ? "refused"
  : r.status === 503 && r.body?.error === "files_routes_unavailable" ? "none" : "answer";

/** @param {{ machines?: any }} [o] */
export function createMachineFiles({ machines = machinesDefault } = {}) {
  /** Folder listings from that machine, kept a moment for the mirror check (a film asks for many parts in a row). */
  return async function handle(/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ { path: p, daemon, json, by = null, body = null, bytes = null, noBytes = null, mirror = null }) {
    const m = /^\/([^/]+)\/(roots|tree|read|versions|raw|write|resolve)$/.exec(p ?? ""); if (!m) return false;
    if (m[2] === "write" ? req.method !== "POST" : req.method !== "GET") return false;
    let machine = ""; try { machine = decodeURIComponent(m[1]); } catch { return json(404, { ok: false, why: MWORDS.unknown }), true; }   // a malformed % is no machine
    const verb = m[2];
    const get = (/** @type {string} */ x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const known = HOST_ID.test(machine) && (list.machines ?? []).find((/** @type {any} */ x) => x?.id === machine);
    if (!known) return json(404, { ok: false, why: MWORDS.unknown }), true;
    const name = String(known.name ?? machine), host = `host=${encodeURIComponent(machine)}`;
    const query = new URL(req.url ?? "/", "http://x").searchParams, q = (/** @type {string} */ k) => query.get(k) ?? "";
    // Each failure in its own words: an older Core, a machine not reached, this Studio's OpenRig refused there (auth), an OpenRig with no
    // file sharing at all (its 503 files_routes_unavailable), else the origin's own refusal (not available).
    // A machine Core lists as unreachable is said as that first: an older Core refuses the read before dialing, which would otherwise read
    // "needs a newer OpenRig" for a machine that's simply down.
    const down = known.reach === "unreachable";
    const fail = (/** @type {any} */ r) => down || unreachable(r) ? json(503, { ok: false, status: 503, why: MWORDS.unreachable(name) })
      : older(r) ? json(409, { ok: false, status: 409, older: true, why: MWORDS.older(name) })
      : refusedSignIn(r) ? json(502, { ok: false, status: 502, why: MWORDS.refused(name) })
      : r.status === 503 && r.body?.error === "files_routes_unavailable" ? json(200, { ok: false, none: true, why: MWORDS.noFiles(name) })
      : json(r.status === 400 || r.status === 403 || r.status === 404 ? 404 : 502, { ok: false, why: MWORDS.notHere(name) });
    if (verb === "roots") {
      const r = await get(`/api/files/roots?${host}`).catch(() => null);
      if (r?.status !== 200 || !Array.isArray(r.body?.roots)) return fail(r), true;
      const listed = r.body.roots.filter((/** @type {any} */ x) => typeof x?.name === "string" && x.name);
      // writes and versioned as that machine's Core says them (an older Core says neither: read only there, as before).
      const roots = listed.filter((/** @type {any} */ x) => ROOT.test(x.name)).map((/** @type {any} */ x) => ({ id: `m:${machine}:${x.name}`, name: x.name,
        ...(x.writes === true ? { writes: true } : {}), ...(typeof x.versioned === "boolean" ? { versioned: x.versioned } : {}) }));
      // "Shares no folders" only when Core listed none; a listed folder this Studio can't name is said as such, never as none.
      return json(200, roots.length ? { roots } : listed.length ? { ok: false, why: MWORDS.notHere(name) } : { ok: false, none: true, why: MWORDS.noneShared(name) }), true;
    }
    // A path an agent on that machine wrote (its answer in a Needs you card): the shared folder holding it (the most specific, by that Core's
    // own folder paths) and its path there, checked in its folder's listing. The folder's absolute path never goes to the page; a relative
    // name, a path outside every shared folder, or one that isn't there is no file (the page leaves it as words); a folder only when entry=1.
    if (verb === "resolve") {
      const name = referenceName(q("target")), entry = q("entry") === "1";
      if (name === null || !name.startsWith("/") || /[\x00-\x1f\x7f]/.test(name)) return json(200, { ok: false }), true;
      const r = await get(`/api/files/roots?${host}`).catch(() => null);
      if (r?.status !== 200 || !Array.isArray(r.body?.roots)) return fail(r), true;
      const roots = r.body.roots.filter((/** @type {any} */ x) => typeof x?.name === "string" && ROOT.test(x.name) && typeof x.path === "string" && x.path.startsWith("/"))
        .map((/** @type {any} */ x) => ({ name: String(x.name), base: absNorm(String(x.path)) })).sort((/** @type {any} */ a, /** @type {any} */ b) => b.base.length - a.base.length);
      // The exact name first, then without a trailing :line[:column] (a file only).
      for (const cand of [...new Set([absNorm(name), absNorm(withoutLine(name))])]) {
        const hit = roots.find((/** @type {any} */ x) => cand === x.base || cand.startsWith(x.base === "/" ? "/" : `${x.base}/`)); if (!hit) continue;
        const inside = cand === hit.base ? "" : cand.slice(hit.base === "/" ? 1 : hit.base.length + 1), root = `m:${machine}:${hit.name}`;
        if (!inside) { if (entry) return json(200, { ok: true, file: { root, path: "" }, dir: true }), true; continue; }
        const cut = inside.lastIndexOf("/"), parent = cut < 0 ? "" : inside.slice(0, cut), leaf = inside.slice(cut + 1);
        const l = await get(`/api/files/list?root=${encodeURIComponent(hit.name)}&path=${encodeURIComponent(parent)}&${host}`).catch(() => null);
        if (l?.status !== 200 || !Array.isArray(l.body?.entries)) { if (l && (l.status === 400 || l.status === 404) && !older(l)) continue; return fail(l), true; }
        const e = l.body.entries.find((/** @type {any} */ x) => x?.name === leaf);
        if (e && (e.type !== "dir" || entry)) return json(200, { ok: true, file: { root, path: inside }, ...(e.type === "dir" ? { dir: true } : {}) }), true;
      }
      return json(200, { ok: false }), true;
    }
    // A save names its folder and file in its body; every read in its query.
    const named = (/** @type {string} */ k) => (verb === "write" ? String(body?.[k] ?? "") : q(k));
    const at = machineRootOf(named("root")); if (!at || at.machine !== machine) return json(404, { ok: false, why: MWORDS.notHere(name) }), true;
    const rel = named("path").replace(/^\/+/, "");
    if (verb === "tree") {
      const r = await get(`/api/files/list?root=${encodeURIComponent(at.root)}&path=${encodeURIComponent(rel)}&${host}`).catch(() => null);
      // Not a folder (the origin can't list a file): the page asks read next, as it does for this machine's files. Any other failure
      // (older, unreachable, refused) is said here, never read as a file.
      if (r?.status !== 200 || !Array.isArray(r.body?.entries)) return r && (r.status === 400 || r.status === 404 || r.status === 500) && !older(r) ? (json(404, { ok: false, status: 404 }), true) : (fail(r), true);
      // A link or other entry ("other": a symlink the origin resolves on read) is listed as a file, so a folder never reads empty for it.
      const entries = r.body.entries.filter((/** @type {any} */ e) => typeof e?.name === "string" && (e.type === "dir" || e.type === "file" || e.type === "other"))
        .map((/** @type {any} */ e) => ({ name: e.name, dir: e.type === "dir", ...(Number.isFinite(e.size) ? { size: e.size } : {}), ...(typeof e.mtime === "string" ? { changed: e.mtime } : {}) }));
      return json(200, { entries }), true;
    }
    const where = `root=${encodeURIComponent(at.root)}&path=${encodeURIComponent(rel)}&${host}`;
    if (verb === "read") {
      // ?rev=: one of the file's Git versions there, by the full commit id its versions gave; never a ref expression.
      const rev = query.get("rev");
      if (rev !== null && !GIT_REV.test(rev)) return json(400, { ok: false, why: "That isn't one of this file's versions." }), true;
      const r = await get(`/api/files/read?${where}${rev ? `&rev=${rev}` : ""}`).catch(() => null);
      if (rev && r?.status === 400) return json(400, { ok: false, why: OLDER_REVS }), true;
      if (r?.status !== 200 || typeof r.body?.content !== "string") return fail(r), true;
      // An older Core reads the file as it is now and ignores rev: never shown as that version.
      if (rev && r.body.rev !== rev) return json(400, { ok: false, why: OLDER_REVS }), true;
      if (r.body.binary === true) return json(415, { ok: false, status: 415 }), true;
      // mtime (ms, as this machine's Files gives it) is what a save names as the version it edits; contentHash stays here for a save to
      // a folder Core writes itself.
      const ms = typeof r.body.mtime === "string" ? Date.parse(r.body.mtime) : Number(r.body.mtime);
      return json(200, { text: r.body.content, truncated: r.body.truncated === true, ...(Number.isFinite(ms) && !rev ? { mtime: ms } : {}), ...(rev ? { rev } : {}) }), true;
    }
    if (verb === "versions") {
      const r = await get(`/api/files/versions?${where}`).catch(() => null);
      if (r?.status !== 200 || !Array.isArray(r.body?.versions)) return fail(r), true;
      if (r.body.store !== "git") return json(200, { versions: [] }), true;
      // Each version's by and note are data: one line, capped; by null is unknown (a change made outside Studio there).
      const line = (/** @type {unknown} */ s, /** @type {number} */ n) => (typeof s === "string" ? s.replace(/[\r\n\t]+/g, " ").trim().slice(0, n) : "");
      const versions = r.body.versions.filter((/** @type {any} */ x) => GIT_REV.test(String(x?.rev ?? "")) && typeof x?.at === "string")
        .map((/** @type {any} */ x) => ({ rev: x.rev, at: x.at, by: line(x.by, 120) || null, note: line(x.note, 200) }));
      return json(200, { store: "git", versions }), true;
    }
    if (verb === "raw") {
      // This Studio's mirror of that folder (cfg.mirrors): the file is served from here when the copy is the same file, the size and
      // change time that machine lists for it now; anything else reads through as below. Only a file inside the mirror, by its real path
      // (a link out of it is never followed), is ever served; a path that climbs out of the folder is refused.
      if (typeof mirror === "string" && mirror && typeof bytes === "function") {
        const copy = mirrorFile(mirror, rel);
        if (copy === "outside") return json(404, { ok: false, why: MWORDS.notHere(name) }), true;
        if (copy) {
          // That machine's listing of the folder, asked now on every read (as itself, however its path is spelled): a file changed there since
          // the last read is never served from an older copy. A machine that can't be asked reads through, and says so.
          const norm = rel.split("/").filter((x) => x && x !== ".").join("/"), cut = norm.lastIndexOf("/");
          const dir = cut < 0 ? "" : norm.slice(0, cut), leaf = norm.slice(cut + 1);
          const l = await get(`/api/files/list?root=${encodeURIComponent(at.root)}&path=${encodeURIComponent(dir)}&${host}`).catch(() => null);
          const entries = l?.status === 200 && Array.isArray(l.body?.entries) ? l.body.entries : null;
          // Only a plain file there: a link (listed as "other") is that machine's Core's call, so it reads through.
          const e = entries?.find((/** @type {any} */ x) => x?.name === leaf && x.type === "file");
          // Size exactly; the change time to the whole second, as a copy keeps it (rsync's and cp -p's own check). The copy opened is the one
          // compared: localAnswer re-checks its device, inode, size and change time.
          const same = e && e.size === copy.size && typeof e.mtime === "string" && Math.floor(Date.parse(e.mtime) / 1000) === Math.floor(copy.mtimeMs / 1000);
          const local = same ? localAnswer(copy, req.headers?.range, RAW_CHUNK) : null;
          if (local) { await bytes(local, rel); return true; }
        }
      }
      const range = req.headers?.range ? boundedRange(req.headers.range) : null;
      const r = typeof daemon.raw === "function" ? await daemon.raw(`/api/files/asset?${where}`, range ? { range } : {}).catch(() => null) : null;
      // A read that didn't come is said as what happened, never as a file that isn't there: too slow (home Core's read-through gave up), not
      // reached, or an older Core; only that machine's own "no" is a 404.
      // A start past the end is that machine's own 416, passed on with its Content-Range (taken before any failure's body is read).
      if (r?.status === 416 && typeof bytes === "function") { await bytes(r, rel); return true; }
      // An origin's authentication door may answer 401 itself (JSON or HTML), passed through by Core without a failure-class wrapper.
      if (refusedSignIn(r)) {
        await r.body?.cancel().catch(() => {});
        return json(502, { ok: false, why: MWORDS.refused(name) }), true;
      }
      if (r && !r.ok && r.status !== 206 && r.status !== 404) {
        const b = await r.json().catch(() => null), failed = { status: r.status, body: b };
        if (down) return json(503, { ok: false, why: MWORDS.unreachable(name) }), true;
        if (older(failed)) return json(409, { ok: false, why: MWORDS.older(name) }), true;
        if (unreachable(failed)) return json(/timed out/.test(String(b?.detail ?? "")) ? 504 : 503, { ok: false, why: /timed out/.test(String(b?.detail ?? "")) ? MWORDS.tooSlow(name) : MWORDS.unreachable(name) }), true;
        // That machine's own answer (a path outside its folders, a file it couldn't read, no files shared) and a sign-in refused there are
        // said as its other reads say them (fail, above), never as "couldn't be reached"; a read of bytes never answers 200 here.
        if (typeof b?.error === "string") {
          const refused = refusedSignIn(failed), none = r.status === 503 && b.error === "files_routes_unavailable";
          return json(refused ? 502 : none ? 503 : r.status === 400 || r.status === 403 ? 404 : 502, { ok: false, why: refused ? MWORDS.refused(name) : none ? MWORDS.noFiles(name) : MWORDS.notHere(name) }), true;
        }
      }
      if (!r) return json(503, { ok: false, why: MWORDS.unreachable(name) }), true;
      // A missing file is that machine's own no. The media player's retry read needs these words too, not an empty byte response.
      if (r.status === 404) {
        await r.body?.cancel().catch(() => {});
        return json(404, { ok: false, why: MWORDS.notHere(name) }), true;
      }
      // Any other failure but its own 404 is not reached.
      if (!r.ok && r.status !== 206 && r.status !== 404) return json(503, { ok: false, why: MWORDS.unreachable(name) }), true;
      if ((!r.ok && r.status !== 206) || typeof bytes !== "function") { if (typeof noBytes === "function") noBytes(404); else { res.writeHead(404); res.end(); } return true; }
      await bytes(r, rel); return true;
    }
    await write(); return true;

    // A save: to a folder that machine's Studio keeps (studioFiles), that Studio's own write by the version it was read at (baseMtime), so
    // it is one Git version there by who saved it here; to a folder its Core writes itself, Core's write by the version and content hash
    // read just now (a change since baseMtime is a conflict before anything is sent). Answers as this machine's own Files write does.
    async function write() {
      const b = body && typeof body === "object" ? body : {};
      if (typeof b.content !== "string") return json(400, { ok: false, why: "That edit couldn't be read." });
      if (typeof b.baseMtime !== "number" || !Number.isFinite(b.baseMtime)) return json(400, { ok: false, why: "Open the file again before saving it." });
      const rs = await get(`/api/files/roots?${host}`).catch(() => null);
      const root = (rs?.body?.roots ?? []).find((/** @type {any} */ x) => x?.name === at.root);
      if (rs?.status !== 200) return fail(rs);
      // A Core that lists the folder as not taking changes (its own setting) is said as that; one that says nothing is an older Core.
      // Which side can't carry it: this computer's OpenRig (older here), that machine's, or the folder's own setting there.
      if (!root || root.writes !== true) return json(403, { ok: false, why: root?.writes === false ? MWORDS.folderReadOnly(name) : MWORDS.noWrites(name) });
      // A folder that machine's Studio keeps, while that Studio hasn't answered its Core: nothing is sent, and it's said.
      if (root.studioFiles === null) return json(503, { ok: false, code: "not_saved", why: MWORDS.studioDown(name) });
      const conflict = (/** @type {string} */ text, /** @type {number} */ mtime) => json(409, { ok: false, conflict: true, why: CHANGED, text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT, ...(Number.isFinite(mtime) ? { mtime } : {}) });
      let send;
      if (root.studioFiles === true) send = { root: at.root, path: rel, content: b.content, baseMtime: b.baseMtime };
      else {
        const now = await get(`/api/files/read?${where}`).catch(() => null);
        if (now?.status !== 200 || typeof now.body?.content !== "string") return now && (now.status === 400 || now.status === 404) && !older(now) ? json(404, { ok: false, code: "gone", why: GONE }) : fail(now);
        const ms = Date.parse(String(now.body.mtime));
        if (!Number.isFinite(ms) || Math.abs(ms - b.baseMtime) > 1) return conflict(now.body.content, ms);
        send = { root: at.root, path: rel, content: b.content, expectedMtime: now.body.mtime, expectedContentHash: now.body.contentHash };
      }
      const r = typeof daemon.post === "function" ? await daemon.post(`/api/files/write?${host}`, send, by).catch(() => null) : null;
      if (!r || r.status === 0) return json(503, { ok: false, code: "maybe_saved", why: MAYBE_SAVED });
      const o = r.body ?? {};
      if (r.status === 200) {
        const ms = Number.isFinite(o.mtime) ? o.mtime : Date.parse(String(o.newMtime ?? ""));
        return json(200, { ok: true, ...(Number.isFinite(ms) ? { mtime: ms } : {}), ...(GIT_REV.test(String(o.rev ?? "")) ? { rev: o.rev } : {}) });
      }
      if (r.status === 405) return json(403, { ok: false, code: "not_saved", why: MWORDS.updateHere(name) });   // this computer's Core doesn't carry saves yet
      if (r.status === 409 && typeof o.content === "string") return conflict(o.content, Number(o.mtime));
      if (r.status === 409) {   // Core's own write_conflict names no text: read what's there now
        const now = await get(`/api/files/read?${where}`).catch(() => null);
        return typeof now?.body?.content === "string" ? conflict(now.body.content, Date.parse(String(now.body.mtime))) : json(409, { ok: false, conflict: true, why: CHANGED });
      }
      if (r.status === 404) return json(404, { ok: false, code: "gone", why: GONE });
      if (r.status === 413) return json(413, { ok: false, why: "That's too long to save here. Nothing was changed." });
      if (r.status === 415) return json(415, { ok: false, why: "This file isn't text, so it can't be saved here. Nothing was changed." });
      // Core says which failures may have saved (read again before saving again) and which sent nothing.
      const err = String(o.error ?? "");
      if (err === "studio_files_unavailable" || err === "remote_write_failed" || o.outcome === "not_sent") return json(503, { ok: false, code: "not_saved", why: err === "studio_files_unavailable" ? MWORDS.studioDown(name) : MWORDS.notSaved(name) });
      if (/indeterminate/.test(err) || r.status === 504 || (r.status === 502 && failureOf(r) !== "auth-failed")) return json(503, { ok: false, code: "maybe_saved", why: MAYBE_SAVED });
      return fail(r);
    }
  };
}
export default createMachineFiles();
