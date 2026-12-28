#!/usr/bin/env node
// code-result: record what a delivery row delivered, as the evidence that counts it as shipped. Reads only `rig` and `git`.
//
//   node code-result.mjs <row> --repo <path> --base <commit> --revision <commit> [--branch <name>] [--paths a,b] [--close] [--note <text>]
//        [--tests-passed N --tests-failed N [--tests-skipped N] [--tests-command "<command>"] [--tests-failing "name one,name two"]]
//
// It writes an openrig.code-result/v1 manifest { kind, repo, base, revision, paths, branch? } under the daemon's shared root (so the
// daemon can read it back), at <root>/code-results/<project>/<slice>/<row>.json, the project and slice taken from the row's tags. With
// --close it closes the row done with that manifest as its evidenceRef, then reads it back with `rig queue artifact` and checks the
// daemon parsed it as a code result. Without --close it only writes the file and prints its path, for a row you close yourself.
//
// A Work item counts as shipped on the day its delivery row (a merge, a pin or a release, tagged slice:<id>) closes with one of these as
// its evidence. A QA pass, a review or an acceptance is never a delivery row.
//   base, revision  any commit names git knows; they're written as full commit ids (a branch or a short id isn't exact)
//   repo            written as the repository's origin URL when it has one, else its absolute path
//   paths           the files that changed from base to revision (git diff --name-only) unless --paths names them
//   tests           optional: the tests the work ran at this revision, as counts (passed, failed, skipped), the command and up to 20
//                   failing names, with the time it was recorded. Studio shows them with the change. Never test output.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The origin as it's safe to write into a shared folder: a URL's user and password (an access token in a token-cloned repo) are
 *  dropped, and so are its query and fragment; an scp-style origin names no secret and is kept as it is. */
export function cleanRepo(origin) {
  const r = String(origin ?? "").trim();
  if (/^[a-z][\w+.-]*:\/\//i.test(r)) {
    try { const u = new URL(r); u.username = ""; u.password = ""; u.search = ""; u.hash = ""; return u.toString(); } catch { return null; }
  }
  return r;
}
/** The --tests-* flags as the manifest's tests record, or null when none is given; throws with the reason when they don't make one.
 *  opt(name) returns a flag's value or null. */
export function testsFrom(opt, now = () => new Date().toISOString()) {
  const names = ["--tests-passed", "--tests-failed", "--tests-skipped", "--tests-command", "--tests-failing"];
  if (!names.some((n) => opt(n) !== null)) return null;
  const count = (n) => { const v = opt(n); if (v === null) return undefined; if (!/^\d{1,7}$/.test(v)) throw new Error(`${n} must be a whole number`); return Number(v); };
  const passed = count("--tests-passed"), failed = count("--tests-failed"), skipped = count("--tests-skipped");
  if (passed === undefined || failed === undefined) throw new Error("--tests-passed and --tests-failed are both needed to record tests");
  const command = opt("--tests-command");
  if (command !== null && (command.length > 200 || !command.trim())) throw new Error("--tests-command must be one short line");
  const failing = opt("--tests-failing") === null ? undefined : opt("--tests-failing").split(",").map((x) => x.trim()).filter(Boolean);
  if (failing && (failing.length > 20 || failing.some((x) => x.length > 200))) throw new Error("--tests-failing names at most 20 short tests");
  return { passed, failed, ...(skipped !== undefined ? { skipped } : {}), ...(command ? { command } : {}), ...(failing?.length ? { failing } : {}), at: now() };
}
/** The change's Studio link, /work/change/<repo>@<base>..<revision>, with repo written as the Press writes it (digests.mjs changeLink): a
 *  hosted repo as host/owner/name, a local one by its folder name. The item's closing answer links it, so the change opens in Studio. */
export function changeHref(repo, base, revision) {
  const r = String(repo ?? "");
  const m = /^[a-z][\w+.-]*:\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(r) || /^[\w.-]+@([\w.-]+):([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(r);
  const name = m ? `${m[1].toLowerCase()}/${m[2]}/${m[3]}` : (path.basename(r || "repo").replace(/\.git$/, "").replace(/[^\w.-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80) || "repo");
  return `/work/change/${name}@${base}..${revision}`;
}
/** One plain path segment (a project, a slice, a row id): no '/', no '..', nothing hidden, so the manifest stays under its folder. */
export const plainSegment = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(s) && !s.includes("..");
// The rest runs only as a script (tests import the two checks above).
// realpath, as digests.mjs does: run through a symlinked skill folder, import.meta.url is the real path.
const isMain = (() => { try { return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) await main();
async function main() {

const RIG = process.env.RIG_BIN || "rig";
const KIND = "openrig.code-result/v1";
const run = (bin, args, opts = {}) => execFileSync(bin, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const rigJson = (args) => JSON.parse(run(RIG, [...args, "--json"]));
const fail = (why) => { console.error(`code-result: ${why}`); process.exit(1); };

const argv = process.argv.slice(2);
const row = argv[0] && !argv[0].startsWith("--") ? argv[0] : null;
const opt = (name) => { const i = argv.indexOf(name); return i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null; };
const flag = (name) => argv.includes(name);
if (!row) fail("usage: node code-result.mjs <row> --repo <path> --base <commit> --revision <commit> [--branch <name>] [--paths a,b] [--close] [--note <text>]");
const repoDir = opt("--repo"), baseName = opt("--base"), revName = opt("--revision");
if (!repoDir || !baseName || !revName) fail("--repo, --base and --revision are required");

// The row: its tags give the project and slice the manifest is filed under. A delivery row must name its slice.
let item;
try { item = rigJson(["queue", "show", row, "--full"]); } catch (e) { fail(`can't read row ${row}: ${e.stderr || e.message}`); }
const tag = (prefix) => (item.tags || []).find((t) => t.startsWith(prefix))?.slice(prefix.length) || null;
const slice = tag("slice:"), project = tag("project:") || "unscoped";
if (!slice) fail(`row ${row} has no slice:<id> tag, so what it ships can't be counted (rig queue tag ${row} --tags slice:<id>)`);
// The manifest's path is built from these: each must be one plain segment, so a tag can't write outside the code-results folder.
for (const [what, v] of [["row id", row], ["project tag", project], ["slice tag", slice]]) if (!plainSegment(v)) fail(`the ${what} "${v}" isn't a plain name (letters, digits, '.', '_' and '-'), so no manifest was written`);

// Full commit ids, the paths that changed, and where the repository lives.
const git = (args) => run("git", ["-C", path.resolve(repoDir), ...args]);
const full = (name) => { try { return git(["rev-parse", "--verify", `${name}^{commit}`]); } catch { return fail(`${name} isn't a commit in ${repoDir}`); } };
const base = full(baseName), revision = full(revName);
if (base === revision) fail("base and revision are the same commit: nothing was delivered");
const paths = opt("--paths") ? opt("--paths").split(",").map((p) => p.trim()).filter(Boolean) : git(["diff", "--name-only", `${base}..${revision}`]).split("\n").filter(Boolean);
let repo;
try { repo = cleanRepo(git(["remote", "get-url", "origin"])); } catch { repo = null; }
if (!repo) repo = path.resolve(repoDir);
const branch = opt("--branch");
let tests;
try { tests = testsFrom(opt); } catch (e) { fail(e.message); }
const manifest = { kind: KIND, repo, base, revision, paths, ...(branch ? { branch } : {}), ...(tests ? { tests } : {}) };

// Under the daemon's shared root (the one named "workspace", else the first), so `rig queue artifact` and Studio can read it.
// The daemon's shared roots, as GET /api/files/roots lists them.
const port = () => { if (process.env.OPENRIG_PORT) return process.env.OPENRIG_PORT; try { return run(RIG, ["config", "get", "daemon.port"]) || "7433"; } catch { return "7433"; } };
let roots = null;
try { roots = JSON.parse(run("curl", ["-sf", `http://127.0.0.1:${port()}/api/files/roots`])).roots; } catch { /* below */ }
if (!Array.isArray(roots) || !roots.length) fail("the daemon shares no file roots, so it couldn't read the manifest back");
const root = roots.find((r) => r.name === "workspace") || roots[0];
const file = path.join(root.path, "code-results", project, slice, `${row}.json`);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");

if (!flag("--close")) { console.log(file); process.exit(0); }
const note = opt("--note") || `Delivered [${path.basename(repo).replace(/\.git$/, "")} ${revision.slice(0, 12)}](${changeHref(repo, base, revision)}) (from ${base.slice(0, 12)}, ${paths.length} files${
  tests ? `; tests ${tests.passed} passed, ${tests.failed} failed` : ""}).`;
run(RIG, ["queue", "update", row, "--state", "done", "--closure-reason", opt("--closure-reason") || "no-follow-on", "--evidence-ref", file, "--note", note, "--resolution", note]);
const back = rigJson(["queue", "artifact", row]);
if (!back.codeResult) fail(`row closed, but the daemon didn't read a code result back: ${back.codeResultIssue || back.unavailable || "no codeResult"}`);
console.log(`${row} closed with ${file}: ${back.codeResult.revision.slice(0, 12)}, ${back.codeResult.paths.length} files`);
}
