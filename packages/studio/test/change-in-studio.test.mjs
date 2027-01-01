// A change opens in Studio: the files and lines a code result's commits changed, read from a checkout on this
// machine, only in known folders, bounded, and said plainly when it can't be shown.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readChange, readScope, candidates, parseNumstat, splitDiff, findCheckout, _resetChanges, CAPS } from "../server/places/lib/change.mjs";
import handle from "../server/places/change.mjs";

const g = (dir, ...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();

/** A repo in a fresh root: base commit, then a change that edits one file, adds one, renames one and adds a binary. */
function repo(name = "pantry") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "change-root-"));
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  g(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "pantry.mjs"), "export const add = (a, b) => a + b;\n");
  fs.writeFileSync(path.join(dir, "old-name.md"), "notes\n".repeat(20));
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "base");
  const base = g(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "pantry.mjs"), "export const add = (a, b) => a + b;\nexport const list = () => [];\n");
  fs.writeFileSync(path.join(dir, "pantry.test.mjs"), "import test from 'node:test';\n");
  fs.renameSync(path.join(dir, "old-name.md"), path.join(dir, "new-name.md"));
  fs.writeFileSync(path.join(dir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0]));
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "add and list");
  return { root, dir, base, revision: g(dir, "rev-parse", "HEAD") };
}

test("a change opens from a Files root's checkout: each file with its lines added and removed and its own diff", async () => {
  _resetChanges();
  const r = repo();
  const a = await readChange(`pantry@${r.base}..${r.revision}`, { roots: { work: r.root } });
  assert.equal(a.ok, true, a.why);
  const c = a.change;
  assert.equal(c.revision, r.revision);
  assert.equal(c.base, r.base);
  const by = Object.fromEntries(c.files.map((f) => [f.path, f]));
  assert.deepEqual([by["pantry.mjs"].added, by["pantry.mjs"].removed], [1, 0]);
  assert.match(by["pantry.mjs"].diff, /^@@ .*\n(?:.*\n)*\+export const list = \(\) => \[\];/m);
  assert.equal(by["new-name.md"].from, "old-name.md", "a rename names where it came from");
  assert.equal(by["logo.png"].binary, true);
  assert.equal(by["logo.png"].diff, undefined, "a binary file has no text diff");
  assert.equal(c.added, 2);
  assert.equal(c.cut, false);
});

test("a short id and a single commit (no base) open too, with the exact commits named", async () => {
  _resetChanges();
  const r = repo();
  const a = await readChange(`pantry@${r.revision.slice(0, 9)}`, { roots: { work: r.root } });
  assert.equal(a.ok, true, a.why);
  assert.equal(a.change.revision, r.revision);
  assert.equal(a.change.base, r.base, "a single commit is its change from its parent");
});

test("only known folders are read: a checkout outside every root and seat folder isn't found, and says so in words", async () => {
  _resetChanges();
  const r = repo();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "change-empty-"));
  const a = await readChange(`github.com/demo/pantry@${r.base}..${r.revision}`, { roots: { work: elsewhere }, seatDirs: [] });
  assert.equal(a.ok, false);
  assert.equal(a.why, "This change isn't in any folder this Studio reads.");
  assert.equal(a.forge, `https://github.com/demo/pantry/compare/${r.base}...${r.revision}`, "the forge link is kept for the page to offer");
  // A seat's launch folder is a known folder.
  _resetChanges();
  const b = await readChange(`github.com/demo/pantry@${r.base}..${r.revision}`, { roots: { work: elsewhere }, seatDirs: [r.dir] });
  assert.equal(b.ok, true, b.why);
});

test("a target that isn't a change is refused before git runs", async () => {
  let ran = 0;
  const run = async () => { ran++; return { ok: true, out: "" }; };
  for (const bad of ["", "pantry", "pantry@notahex", "../x@abcdef1", "pantry@abcdef1..;rm", "a b@abcdef1"]) {
    const a = await readChange(bad, { roots: {} }, { run });
    assert.equal(a.ok, false, bad);
  }
  assert.equal(ran, 0);
});

test("a file past its own cap is cut at a line end and says so", () => {
  const big = `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n${"+line\n".repeat(50_000)}`;
  const [one] = splitDiff(big, 1000);
  assert.equal(one.cut, true);
  assert.ok(one.text.length <= 1000);
  assert.ok(one.text.endsWith("\n"), "cut at a line end");
  assert.ok(CAPS.totalBytes >= CAPS.fileBytes && CAPS.files > 0 && CAPS.folders > 0);
});

test("a change past the total: the file in progress is marked cut at its last full line, and files past it say they were cut", async () => {
  _resetChanges();
  const r = repo();
  const real = (await import("../server/places/lib/change.mjs")).git;
  // git as it is, except the whole diff, which comes back cut in the middle of the second file's last line.
  const run = async (dir, args, o) => {
    if (args[0] !== "diff" || args.includes("--numstat")) return real(dir, args, o);
    const full = await real(dir, args, { ...o, max: 1 << 20 });
    const cutAt = full.out.indexOf("+export const list") + 10;
    return { ok: true, out: full.out.slice(0, cutAt), cut: true };
  };
  const a = await readChange(`pantry@${r.base}..${r.revision}`, { roots: { work: r.root } }, { run });
  assert.equal(a.ok, true, a.why);
  assert.equal(a.change.cut, true);
  const files = a.change.files.filter((f) => !f.binary);
  const inProgress = files.find((f) => f.path === "pantry.mjs");
  assert.equal(inProgress.cut, true, "the file being read when the total was reached is marked cut");
  assert.ok(inProgress.diff === "" || inProgress.diff.endsWith("\n"), "never a half line");
  assert.doesNotMatch(inProgress.diff, /\+export const list/, "the cut line isn't shown");
  for (const f of files.slice(files.indexOf(inProgress) + 1)) assert.deepEqual([f.diff, f.cut], [null, true], f.path);
});

test("a file that becomes a symlink (one numstat entry, two diff chunks) doesn't shift a later file's lines", async () => {
  _resetChanges();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "change-type-"));
  const dir = path.join(root, "pantry");
  fs.mkdirSync(dir);
  g(dir, "init", "-q");
  for (const f of ["a.txt", "b.txt", "c.txt"]) fs.writeFileSync(path.join(dir, f), `${f} one\n`);
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "base");
  const base = g(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "a.txt"), "a.txt two\n");
  fs.rmSync(path.join(dir, "b.txt")); fs.symlinkSync("a.txt", path.join(dir, "b.txt"));
  fs.writeFileSync(path.join(dir, "c.txt"), "c.txt two\n");
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "typechange");
  const a = await readChange(`pantry@${base}..${g(dir, "rev-parse", "HEAD")}`, { roots: { work: root } });
  assert.equal(a.ok, true, a.why);
  const by = Object.fromEntries(a.change.files.map((f) => [f.path, f.diff]));
  assert.match(by["a.txt"], /\+a\.txt two/);
  assert.match(by["c.txt"], /\+c\.txt two/, "c.txt shows its own lines, not b.txt's symlink half");
  assert.doesNotMatch(by["c.txt"], /a\.txt/);
  assert.match(by["b.txt"], /-b\.txt one[\s\S]*\+a\.txt/, "the typechange shows both halves together");
});

test("files are matched to their diff by place, so a path git quotes still shows its lines", () => {
  const out = 'diff --git "a/caf\\303\\251 menu.md" "b/caf\\303\\251 menu.md"\n--- "a/caf\\303\\251 menu.md"\n+++ "b/caf\\303\\251 menu.md"\n@@ -1 +1 @@\n-tea\n+coffee\n'
    + "diff --git a/b.md b/b.md\n--- a/b.md\n+++ b/b.md\n@@ -1 +1 @@\n-x\n+y\n";
  const parts = splitDiff(out);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /\+coffee/);
  assert.match(parts[1].text, /\+y/);
});

test("when it can't tell, it says so and keeps the forge link: a commit check that timed out, a diff that failed", async () => {
  _resetChanges();
  const t = `github.com/demo/pantry@${"a".repeat(40)}..${"b".repeat(40)}`;
  const slow = async () => ({ ok: false, timedOut: true });
  const a = await readChange(t, { roots: {}, seatDirs: ["/srv/one"] }, { run: slow });
  assert.equal(a.why, "This change couldn't be read just now.", "never 'isn't in any folder' when a folder couldn't be checked");
  assert.equal(a.forge, `https://github.com/demo/pantry/compare/${"a".repeat(40)}...${"b".repeat(40)}`);
  _resetChanges();
  const diffFails = async (dir, args) => (args[0] === "cat-file" ? { ok: true } : args[0] === "rev-parse" ? { ok: true, out: `${dir}\n` } : { ok: false });
  const b = await readChange(t, { roots: {}, seatDirs: ["/srv/one"] }, { run: diffFails });
  assert.deepEqual([b.ok, b.why, !!b.forge], [false, "This change couldn't be read just now.", true]);
});

test("git runs with lazy fetching off, so a partial clone can't fetch a missing object (git 2.45 and newer honour it)", async (t) => {
  const src = (await import("node:fs")).readFileSync(new URL("../server/places/lib/change.mjs", import.meta.url), "utf8");
  assert.match(src, /GIT_NO_LAZY_FETCH: "1"/);
  const { git: run } = await import("../server/places/lib/change.mjs");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = run("/", ["--version"], { ms: 100 });
  // Advance before yielding to child-process events; Git's speed is irrelevant.
  t.mock.timers.tick(100);
  const late = await pending;
  assert.equal(late.ok, false, "a git call past its time comes back not ok");
  assert.equal(late.timedOut, true);
});

test("numstat: renames, binaries and plain files, NUL-separated", () => {
  const out = "1\t0\tpantry.mjs\0-\t-\tlogo.png\0" + "0\t0\t\0old-name.md\0new-name.md\0";
  assert.deepEqual(parseNumstat(out), [
    { added: 1, removed: 0, binary: false, path: "pantry.mjs" },
    { added: 0, removed: 0, binary: true, path: "logo.png" },
    { added: 0, removed: 0, binary: false, from: "old-name.md", path: "new-name.md" },
  ]);
});

test("folders matching the repo's name are tried first; hidden and non-git folders aren't candidates", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "change-cands-"));
  for (const d of ["alpha", "pantry", ".hidden", "plain"]) fs.mkdirSync(path.join(root, d));
  for (const d of ["alpha", "pantry", ".hidden"]) fs.mkdirSync(path.join(root, d, ".git"));
  const list = candidates({ roots: { work: root }, seatDirs: ["/srv/seat", "relative/not-used"] }, "github.com/demo/pantry");
  assert.equal(list[0], path.join(root, "pantry"));
  assert.ok(list.includes(root) && list.includes(path.join(root, "alpha")) && list.includes("/srv/seat"));
  assert.ok(!list.some((d) => d.includes(".hidden") || d.endsWith("/plain") || d.startsWith("relative")));
});

test("a folder with only the revision but not the base isn't used", async () => {
  const has = new Set(["/a:rev", "/b:rev", "/b:base"]);
  const run = async (dir, args) => {
    if (args[0] === "cat-file") return { ok: has.has(`${dir}:${args[2].replace("^{commit}", "")}`) };
    if (args[0] === "rev-parse") return { ok: true, out: `${dir}\n` };
    return { ok: false };
  };
  assert.deepEqual(await findCheckout(["/a", "/b"], { base: "base", revision: "rev" }, { run }), { dir: "/b" });
  assert.deepEqual(await findCheckout(["/a"], { base: "base", revision: "rev" }, { run }), { dir: null, timedOut: false });
});

test("the route answers GET /api/places/change/?target=…, refuses a missing target, and is no other route's", async () => {
  _resetChanges();
  const r = repo();
  const call = async (url, method = "GET") => {
    let sent = null;
    const done = await handle({ method, url }, null, { path: "/", daemon: async () => ({ status: 503 }), cfg: { roots: { work: r.root } }, json: (code, obj) => { sent = { code, obj }; } });
    return { done, sent };
  };
  const ok = await call(`/api/places/change/?target=${encodeURIComponent(`pantry@${r.base}..${r.revision}`)}`);
  assert.equal(ok.sent.code, 200);
  assert.equal(ok.sent.obj.ok, true);
  assert.equal((await call("/api/places/change/")).sent.code, 400);
  assert.equal((await call("/api/places/change/?target=x", "POST")).done, false);
});

test("chipOf: the change, its tests and a preview are chips; another machine's link names it; anything else stays a plain link", async () => {
  const { chipOf } = await import("../web/places/work/change.mjs");
  const t = `github.com/demo/pantry@abcdef1..1234567`;
  const c = chipOf(`/work/change/${encodeURIComponent(t)}`);
  assert.deepEqual([c.kind, c.label, c.target, c.peek], ["change", "The change", t, { kind: "change", ref: t }]);
  assert.equal(chipOf("/work/change/pantry@abcdef1#tests").kind, "tests");
  assert.deepEqual(chipOf("/apps/observatory"), { kind: "preview", label: "Preview", href: "/apps/observatory" });
  // Read from another machine's text: never this Studio's repo or app.
  const far = chipOf("/work/change/pantry@abcdef1#tests", { machine: "host-0b1c2d3e" });
  assert.equal(far.href, "/work/change/pantry@abcdef1?machine=host-0b1c2d3e#tests");
  assert.equal(far.peek, undefined);
  assert.equal(chipOf("/apps/observatory?machine=host-0b1c2d3e").label, "Preview on host-0b1c2d3e");
  for (const plain of ["https://github.com/demo/pantry/pull/1", "/work/item/qitem-1", "/work/change/pantry", "/work/change/a b@abcdef1",
    "/apps/x?machine=bad host", "//evil.example/apps/x", "javascript:alert(1)", "", null]) assert.equal(chipOf(plain), null, String(plain));
});

test("forgeOf and diffLines: the forge link for a change this Studio can't read; each diff line marked by what it is", async () => {
  const { forgeOf, diffLines } = await import("../web/places/work/change.mjs");
  assert.equal(forgeOf("github.com/demo/pantry@abcdef1..1234567"), "https://github.com/demo/pantry/compare/abcdef1...1234567");
  assert.equal(forgeOf("gitlab.com/demo/pantry@1234567"), "https://gitlab.com/demo/pantry/-/commit/1234567");
  assert.equal(forgeOf("pantry@1234567"), null);
  assert.deepEqual(diffLines("@@ -1 +1,2 @@\n a\n-b\n+c\n\\ No newline at end of file\n").map((l) => l.kind), ["hunk", "ctx", "del", "add", "note"]);
});

test("the tests a delivery recorded with its code result come with the change, found by its revision; a malformed record isn't shown", async () => {
  _resetChanges();
  const r = repo();
  const folder = path.join(r.root, "code-results", "pantry", "01-add", );
  fs.mkdirSync(folder, { recursive: true });
  const target = `pantry@${r.base}..${r.revision}`;
  const first = await readChange(target, { roots: { work: r.root } });
  assert.equal(first.change.tests, undefined, "none recorded yet");
  fs.writeFileSync(path.join(folder, "qitem-1.json"), JSON.stringify({ kind: "openrig.code-result/v1", repo: r.dir, base: r.base, revision: r.revision, paths: [],
    tests: { passed: 12, failed: 1, skipped: 2, command: "node --test", failing: ["adds an item"], at: "2026-12-25T06:34:00.000Z" } }));
  fs.writeFileSync(path.join(folder, "qitem-2.json"), JSON.stringify({ kind: "openrig.code-result/v1", repo: r.dir, base: r.base, revision: "f".repeat(40), tests: { passed: "lots" } }));
  const { testsFor } = await import("../server/places/lib/change.mjs");
  assert.deepEqual(testsFor(r.revision, { work: r.root }, { now: () => Date.now() + 120_000 }),
    { passed: 12, failed: 1, skipped: 2, command: "node --test", failing: ["adds an item"], at: "2026-12-25T06:34:00.000Z" }, "recorded after a first look: found once the index refreshes");
  assert.equal(testsFor("f".repeat(40), { work: r.root }), null);
  const again = await readChange(target, { roots: { work: r.root } });
  assert.equal(again.change.tests.passed, 12, "a kept change still gets tests recorded after it was first read");
});

test("an agent's text links a change in Studio (Work's How it ended, a Needs you card), and nothing that only looks like one", async () => {
  const { FALLBACK_PATH } = await import("../web/shell/markdown.mjs");
  const b = "a".repeat(40), r = "b".repeat(40);
  for (const ok of [`/work/change/github.com/demo/app@${b}..${r}`, `/work/change/pantry@${r}`, `/work/change/pantry@abcdef1..1234567#tests`, `/work/change/pantry@abcdef1?machine=host-1`])
    assert.match(ok, FALLBACK_PATH, ok);
  for (const bad of ["/work/change/pantry", "/work/change/@abcdef1", "/work/change/pantry@xyz", "/work/changes/pantry@abcdef1"])
    assert.doesNotMatch(bad, FALLBACK_PATH, bad);
});

test("a Files root inside a larger repository doesn't reach that repository's other files; a seat's own checkout still opens", async () => {
  _resetChanges();
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "change-outer-"));
  g(outer, "init", "-q");
  fs.mkdirSync(path.join(outer, "shared"));
  fs.writeFileSync(path.join(outer, "shared", "note.md"), "shared\n");
  fs.writeFileSync(path.join(outer, "private.txt"), "secret one\n");
  g(outer, "add", "-A"); g(outer, "commit", "-qm", "base");
  const base = g(outer, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(outer, "private.txt"), "secret two\n");
  g(outer, "add", "-A"); g(outer, "commit", "-qm", "private edit");
  const t = `outer@${base}..${g(outer, "rev-parse", "HEAD")}`;
  const a = await readChange(t, { roots: { work: path.join(outer, "shared") } });
  assert.equal(a.ok, false);
  assert.equal(a.why, "Studio found this change, but in a repository outside the folders it may read. To open it here, share that repository's own folder in Files.");
  assert.doesNotMatch(JSON.stringify(a), new RegExp(outer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no outside path in the answer");
  // A folder that doesn't hold the commits at all still reads as not found.
  _resetChanges();
  const none = await readChange(t, { roots: { work: fs.mkdtempSync(path.join(os.tmpdir(), "change-none-")) } });
  assert.equal(none.why, "This change isn't in any folder this Studio reads.");
  const b = await readChange(t, { roots: {}, seatDirs: [outer] });
  assert.equal(b.ok, true, "a seat's launch folder is its own, authorized checkout");
  // And a cached answer isn't served once its scope is gone.
  const c = await readChange(t, { roots: {}, seatDirs: [] });
  assert.equal(c.ok, false, "kept per read scope");
});

test("a root commit is its change from the empty tree, never from the working tree", async () => {
  _resetChanges();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "change-rootc-"));
  const dir = path.join(root, "first");
  fs.mkdirSync(dir); g(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "first");
  fs.writeFileSync(path.join(dir, "a.txt"), "uncommitted edit\n");
  const a = await readChange(`first@${g(dir, "rev-parse", "HEAD")}`, { roots: { work: root } });
  assert.equal(a.ok, true, a.why);
  assert.equal(a.change.base, null);
  assert.deepEqual(a.change.files.map((f) => [f.path, f.added, f.removed]), [["a.txt", 1, 0]]);
  assert.match(a.change.files[0].diff, /\+one/);
  assert.doesNotMatch(a.change.files[0].diff, /uncommitted/);
});

test("a file list cut at its cap isn't passed off as the change; a 64-character commit id is a change; per-file cuts count bytes", async () => {
  _resetChanges();
  const t = `github.com/demo/pantry@${"a".repeat(40)}..${"b".repeat(40)}`;
  const run = async (dir, args) => args[0] === "cat-file" ? { ok: true } : args[0] === "rev-parse" ? { ok: true, out: `${dir}\n` }
    : args.includes("--numstat") ? { ok: true, out: "1\t0\ta\0", cut: true } : { ok: true, out: "" };
  const a = await readChange(t, { roots: {}, seatDirs: ["/srv/one"] }, { run });
  assert.deepEqual([a.ok, a.why, !!a.forge], [false, "This change has more files than Studio can list here.", true]);
  _resetChanges();
  const wide = await readChange(`pantry@${"c".repeat(64)}`, { roots: {} });
  assert.notEqual(wide.why, "That isn't a change Studio can read.", "SHA-256 commit ids parse");
  const [cut] = splitDiff(`diff --git a/x b/x\n@@ -0,0 +1 @@\n${"+界界界界\n".repeat(20)}`, 120);
  assert.equal(cut.cut, true, "120 bytes of 3-byte characters is fewer than 120 characters");
  assert.ok(Buffer.byteLength(cut.text) <= 120 && cut.text.endsWith("\n"));
});

test("git shows submodules short, so no submodule's own drivers run and every file keeps one chunk", () => {
  const src = fs.readFileSync(new URL("../server/places/lib/change.mjs", import.meta.url), "utf8");
  assert.match(src, /"diff\.submodule=short"/);
  assert.match(src, /"--submodule=short"/);
});

test("the tests index reads only small manifests, stops at its folder budget, and a bad time voids the record", async () => {
  const { testsOf, testsFor, INDEX_DIRS, MANIFEST_BYTES } = await import("../server/places/lib/change.mjs");
  assert.equal(testsOf({ passed: 1, failed: 0, at: "not-a-time" }), null, "as the daemon reads it");
  let listed = 0, read = 0;
  const dirent = (name, dir) => ({ name, isDirectory: () => dir, isFile: () => !dir });
  const fsx = {
    readdirSync: (d) => { listed++; return d.endsWith("code-results") ? Array.from({ length: 2000 }, (_, i) => dirent(`p${i}`, true)) : d.split("/").length > 4 ? [dirent("big.json", false)] : [dirent("s", true)]; },
    openSync: () => 7, fstatSync: () => ({ size: MANIFEST_BYTES + 1 }), readSync: () => { read++; return 0; }, closeSync: () => {},
  };
  _resetChanges();
  assert.equal(testsFor("f".repeat(40), { work: "/r" }, { fsx }), null);
  assert.ok(listed <= INDEX_DIRS, `${listed} folders listed`);
  assert.equal(read, 0, "an oversized file is never read");
});

test("the page keeps the forge link when the request itself fails", async () => {
  const { changeAnswer } = await import("../web/places/work/change.mjs");
  const t = `github.com/demo/pantry@${"a".repeat(7)}..${"b".repeat(7)}`;
  const a = await changeAnswer(t, { api: async () => { throw new Error("offline"); } });
  assert.equal(a.ok, false);
  assert.equal(a.forge, "https://github.com/demo/pantry/compare/aaaaaaa...bbbbbbb");
  const b = await changeAnswer(t, { api: async () => ({ ok: false, status: 0, why: "This Studio didn't answer." }) });
  assert.deepEqual([b.why, b.forge], ["This Studio didn't answer.", "https://github.com/demo/pantry/compare/aaaaaaa...bbbbbbb"]);
});

test("readScope accepts ..-prefixed checkouts inside a Files root while rejecting parent and sibling escapes", async (t) => {
  _resetChanges();
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "change-dotdot-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const root = path.join(baseDir, "root");
  const insideRepo = path.join(root, "..repo");
  const insideNested = path.join(insideRepo, "nested");
  const outsideRepo = path.join(baseDir, "..outside");
  const siblingRoot = path.join(baseDir, "root-other");
  for (const d of [insideNested, outsideRepo, siblingRoot]) fs.mkdirSync(d, { recursive: true });

  const allow = readScope({ roots: { work: root } });
  assert.equal(allow(root, root), true);
  assert.equal(allow(insideRepo, insideRepo), true);
  assert.equal(allow(insideNested, insideNested), true);
  assert.equal(allow(baseDir, root), false, "parent directory is outside root");
  assert.equal(allow(outsideRepo, root), false, "..-prefixed parent sibling is outside root");
  assert.equal(allow(siblingRoot, root), false, "same-prefix sibling directory is outside root");

  // End-to-end: a real git checkout under root/..repo discovered from a Files root at root/..repo/nested opens cleanly.
  g(insideRepo, "init", "-q");
  fs.writeFileSync(path.join(insideRepo, "a.txt"), "one\n");
  g(insideRepo, "add", "-A"); g(insideRepo, "commit", "-qm", "base");
  const baseSha = g(insideRepo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(insideRepo, "a.txt"), "two\n");
  g(insideRepo, "add", "-A"); g(insideRepo, "commit", "-qm", "edit");
  const revSha = g(insideRepo, "rev-parse", "HEAD");
  const found = await readChange(`nested@${baseSha}..${revSha}`, { roots: { work: root, sub: insideNested } });
  assert.equal(found.ok, true, found.why);
  assert.equal(found.change.revision, revSha);
});
