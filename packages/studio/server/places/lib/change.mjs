// A change, opened in Studio: the files and lines a code result's commits changed (openrig.code-result/v1: repo, base, revision), read
// from a checkout on this machine, so a person sees the change without leaving Studio, and a repo with no remote has one to see too.
//
// Read-only and bounded:
//   - Only known folders are looked in: this Studio's Files roots and their top-level folders, and this daemon's seats' launch folders.
//     A folder is used only when it holds both commits; nothing is written or checked out, and with git 2.45 or newer nothing is fetched
//     either (GIT_NO_LAZY_FETCH keeps a partial clone from fetching a missing object from its promisor remote; older git ignores it).
//   - git runs with its external diff, text conversion and fsmonitor off, so a repository's own config can't run a program here.
//   - The diff is read up to CAPS.totalBytes (each file to CAPS.fileBytes, at most CAPS.files files), and says where it was cut.
//   - Commits never change, so an answer is kept per change (KEEP answers).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { changeOf } from "./briefing.mjs";

export const CAPS = Object.freeze({ files: 300, fileBytes: 120_000, totalBytes: 1_200_000, folders: 80, gitMs: 8_000 });
const KEEP = 40;
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off"];

/** git in a folder, read-only: { ok, out, cut } (out is cut at max bytes, and the process ended then), or { ok: false } on any failure. */
export function git(dir, args, { max = 1 << 20, ms = CAPS.gitMs } = {}) {
  return new Promise((resolve) => {
    let out = Buffer.alloc(0), cut = false, done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    let p;
    try {
      p = spawn("git", ["-C", dir, ...SAFE, ...args], { stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" } });
    } catch { return finish({ ok: false }); }
    const t = setTimeout(() => { p.kill("SIGKILL"); finish({ ok: false, timedOut: true }); }, ms);
    p.stdout.on("data", (b) => {
      if (cut) return;
      out = Buffer.concat([out, b]);
      if (out.length > max) { out = out.subarray(0, max); cut = true; p.kill("SIGKILL"); finish({ ok: true, out: out.toString("utf8"), cut: true }); }
    });
    p.on("error", () => finish({ ok: false }));
    p.on("close", (code) => finish(code === 0 ? { ok: true, out: out.toString("utf8"), cut } : { ok: false }));
  });
}

/** The folders a change may be checked out in, in the order they're tried: those whose name matches the change's repo first. */
export function candidates({ roots = {}, seatDirs = [] } = {}, repo = "", { readdir = fs.readdirSync, exists = fs.existsSync } = {}) {
  const out = [], seen = new Set();
  const add = (d) => { if (typeof d !== "string" || !d.startsWith("/")) return; const r = path.resolve(d); if (!seen.has(r) && out.length < CAPS.folders) { seen.add(r); out.push(r); } };
  for (const base of Object.values(roots ?? {})) {
    add(base);
    let names = [];
    try { names = readdir(base, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort(); } catch { names = []; }
    for (const n of names.slice(0, CAPS.folders)) if (exists(path.join(base, n, ".git"))) add(path.join(base, n));
  }
  for (const d of seatDirs) add(d);
  const name = String(repo).split("/").pop()?.replace(/\.git$/, "") ?? "";
  return name ? [...out.filter((d) => path.basename(d) === name), ...out.filter((d) => path.basename(d) !== name)] : out;
}

const commitIn = (dir, rev, run) => run(dir, ["cat-file", "-e", `${rev}^{commit}`], { max: 1024, ms: 3000 });

/** The first folder that holds the commits (base too, when there is one): { dir }, or { dir: null, timedOut } when none does. timedOut says a
 *  folder couldn't be checked in time, so "it isn't here" isn't known. */
export async function findCheckout(dirs, { base, revision }, { run = git } = {}) {
  let timedOut = false;
  for (const d of dirs) {
    const r = await commitIn(d, revision, run);
    if (!r.ok) { timedOut ||= r.timedOut === true; continue; }
    if (base) { const b = await commitIn(d, base, run); if (!b.ok) { timedOut ||= b.timedOut === true; continue; } }
    const top = await run(d, ["rev-parse", "--show-toplevel"], { max: 4096, ms: 3000 });
    return { dir: top.ok && top.out.trim() ? top.out.trim() : d };
  }
  return { dir: null, timedOut };
}

/** git diff --numstat -z output -> [{ path, from?, added, removed, binary }]. */
export function parseNumstat(out) {
  const parts = String(out ?? "").split("\0"), files = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]); if (!m) continue;
    const binary = m[1] === "-" && m[2] === "-";
    const f = { added: binary ? 0 : Number(m[1]), removed: binary ? 0 : Number(m[2]), binary };
    if (m[3] === "") { f.from = parts[i + 1]; f.path = parts[i + 2]; i += 2; } else f.path = m[3];   // a rename: old and new path follow
    if (f.path) files.push(f);
  }
  return files;
}

const toLineEnd = (text, max) => { const t = text.slice(0, max), nl = t.lastIndexOf("\n"); return nl >= 0 ? t.slice(0, nl + 1) : ""; };
/** A whole diff -> [{ text, cut }], one per file in git's order (the same order as --numstat with the same options, so files are matched by
 *  place, never by parsing a path git may quote). A typechange (a file becoming a symlink, or the reverse) is one numstat entry but two
 *  chunks under the same "diff --git" line, so a chunk whose header repeats the one before is folded into it. Each file's hunks are cut at
 *  fileBytes; when the whole read was cut (totalCut), the last file is the one in progress: it's marked cut and trimmed to its last full line. */
export function splitDiff(out, fileBytes = CAPS.fileBytes, { totalCut = false } = {}) {
  const head = (c) => c.slice(0, c.indexOf("\n") >>> 0);
  const chunks = [];
  for (const c of String(out ?? "").split(/^(?=diff --git )/m)) {
    if (!c.startsWith("diff --git ")) continue;
    const prev = chunks.at(-1);
    if (prev !== undefined && head(prev) === head(c)) chunks[chunks.length - 1] = prev + c.slice(c.search(/^@@ /m) >= 0 ? c.search(/^@@ /m) : c.length);
    else chunks.push(c);
  }
  return chunks.map((chunk, i) => {
    const at = chunk.search(/^@@ /m), body = at < 0 ? "" : chunk.slice(at);
    const last = totalCut && i === chunks.length - 1;
    if (body.length > fileBytes) return { text: toLineEnd(body, fileBytes), cut: true };
    return last ? { text: toLineEnd(body, body.length), cut: true } : { text: body, cut: false };
  });
}

// The tests a delivery recorded with its code result (openrig.code-result/v1 tests, written by code-result.mjs --tests-*): found by the
// revision in each Files root's code-results/<project>/<slice>/<row>.json, a bounded walk kept for INDEX_MS.
export const INDEX_MS = 60_000, INDEX_FILES = 2_000;
const COUNT = (v) => Number.isInteger(v) && v >= 0 && v < 10_000_000;
const SHORT = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
/** A manifest's tests record, checked the way the daemon's codeResultOf checks it, or null. */
export function testsOf(t) {
  if (!t || typeof t !== "object" || Array.isArray(t) || !COUNT(t.passed) || !COUNT(t.failed)) return null;
  if (t.skipped !== undefined && !COUNT(t.skipped)) return null;
  if (t.command !== undefined && !SHORT(t.command, 200)) return null;
  if (t.failing !== undefined && !(Array.isArray(t.failing) && t.failing.length <= 20 && t.failing.every((n) => SHORT(n, 200)))) return null;
  return { passed: t.passed, failed: t.failed, ...(t.skipped !== undefined ? { skipped: t.skipped } : {}), ...(t.command ? { command: t.command } : {}),
    ...(t.failing?.length ? { failing: t.failing } : {}), ...(SHORT(t.at, 40) && Number.isFinite(Date.parse(t.at)) ? { at: t.at } : {}) };
}
let index = null;   // { at, key, byRevision: Map(revision -> tests) }
export function testsFor(revision, roots = {}, { now = Date.now, fsx = fs } = {}) {
  const key = JSON.stringify(Object.values(roots ?? {}).sort());
  if (!index || index.key !== key || now() - index.at > INDEX_MS) {
    const byRevision = new Map(); let n = 0;
    const list = (d) => { try { return fsx.readdirSync(d, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name)); } catch { return []; } };
    for (const base of Object.values(roots ?? {})) {
      const top = path.join(base, "code-results");
      for (const p of list(top)) if (p.isDirectory()) for (const sl of list(path.join(top, p.name))) if (sl.isDirectory())
        for (const f of list(path.join(top, p.name, sl.name))) {
          if (n >= INDEX_FILES) break;
          if (!f.isFile() || !f.name.endsWith(".json")) continue;
          n++;
          try {
            const m = JSON.parse(fsx.readFileSync(path.join(top, p.name, sl.name, f.name), "utf8").slice(0, 64_000));
            const t = m?.kind === "openrig.code-result/v1" && typeof m.revision === "string" ? testsOf(m.tests) : null;
            if (t) byRevision.set(m.revision, t);
          } catch { /* not a manifest: skipped */ }
        }
    }
    index = { at: now(), key, byRevision };
  }
  return index.byRevision.get(revision) ?? null;
}

const kept = new Map();   // target -> answer
export function _resetChanges() { kept.clear(); index = null; }

/**
 * readChange(target, { roots, seatDirs }) -> { ok: true, change: { repo, base, revision, files: [...], added, removed, cut } } or
 * { ok: false, why } in a person's words. target is a Press change target, <repo>@<base>..<revision> or <repo>@<revision>.
 */
export async function readChange(target, where, { run = git, fsx = {} } = {}) {
  const c = changeOf(target);
  if (!c) return { ok: false, why: "That isn't a change Studio can read." };
  // The diff never changes, so it's kept; the tests are looked up each time, since a delivery may record them after a first look.
  const withTests = (a) => { const t = a.ok ? testsFor(a.change.revision, where?.roots) : null; return t ? { ...a, change: { ...a.change, tests: t } } : a; };
  if (kept.has(target)) return withTests(kept.get(target));
  const found = await findCheckout(candidates(where, c.repo, fsx), c, { run }), dir = found.dir;
  if (!dir) return { ok: false, why: found.timedOut ? "This change couldn't be read just now." : "This change isn't in any folder this Studio reads.", forge: c.href };
  // A single commit is its own change from its parent; a short id is expanded so the page names the exact commits.
  const full = async (rev) => (await run(dir, ["rev-parse", "--verify", `${rev}^{commit}`], { max: 200, ms: 3000 })).out?.trim() || rev;
  const revision = await full(c.revision);
  const parent = c.base ? null : await run(dir, ["rev-parse", "--verify", `${revision}^`], { max: 200, ms: 3000 });
  const base = c.base ? await full(c.base) : parent?.ok ? parent.out.trim() : null;
  const range = base ? [base, revision] : ["--root", revision];
  const ns = await run(dir, ["diff", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z", ...range], { max: 2 << 20 });
  if (!ns.ok) return { ok: false, why: "This change couldn't be read just now.", forge: c.href };
  const all = parseNumstat(ns.out);
  const files = all.slice(0, CAPS.files);
  const d = await run(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "-U3", ...range], { max: CAPS.totalBytes });
  if (!d.ok) return { ok: false, why: "This change couldn't be read just now.", forge: c.href };
  const hunks = splitDiff(d.out, CAPS.fileBytes, { totalCut: d.cut === true });
  // A file past where the whole read was cut has no diff, and says it was cut; a binary file never has one.
  const shown = files.map((f, i) => {
    const h = f.binary ? null : hunks[i];
    return { ...f, ...(h ? { diff: h.text, ...(h.cut ? { cut: true } : {}) } : f.binary ? {} : { diff: null, ...(d.cut && i >= hunks.length ? { cut: true } : {}) }) };
  });
  const answer = { ok: true, change: {
    repo: c.host ? `${c.host}/${c.repo}` : c.repo, base, revision, forge: c.href,
    folder: path.basename(dir), files: shown, more: Math.max(0, all.length - files.length),
    added: all.reduce((n, f) => n + f.added, 0), removed: all.reduce((n, f) => n + f.removed, 0), cut: d.cut === true || all.length > files.length,
  } };
  if (kept.size >= KEEP) kept.delete(kept.keys().next().value);
  kept.set(target, answer);
  return withTests(answer);
}
