// /api/studio/info names the UI's commit. server/ui-commit.txt keeps git's literal placeholder in every copy of the source (a checkout
// or a git archive alike), which reads as "unknown"; the packaging step that ships the Studio writes the real commit into its copy.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { uiCommitOf, webBuildOf } from "../server/host.mjs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;

test("uiCommitOf: a 40-hex commit, else unknown", () => {
  assert.equal(uiCommitOf("0123456789abcdef0123456789abcdef01234567\n"), "0123456789abcdef0123456789abcdef01234567");
  for (const t of ["$Format:%H$", "", "01234567", "not a commit", "0123456789ABCDEF0123456789ABCDEF01234567"]) assert.equal(uiCommitOf(t), "unknown", t);
});

test("the file holds git's placeholder (or, in a packaged copy, the commit), and nothing marks it export-subst", () => {
  const body = fs.readFileSync(new URL("../server/ui-commit.txt", import.meta.url), "utf8").trim();
  assert.ok(body === "$Format:%H$" || /^[0-9a-f]{40}$/.test(body), body);
  let attrs = "";
  try { attrs = fs.readFileSync(new URL("../.gitattributes", import.meta.url), "utf8"); } catch { attrs = ""; }
  assert.doesNotMatch(attrs, /ui-commit\.txt.*export-subst/, "a git archive must keep the literal placeholder");
});

test("git archive keeps the literal placeholder (skipped outside a git checkout)", (t) => {
  try { execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }); } catch { t.skip("no git here"); return; }
  const out = execFileSync("sh", ["-c", `git -C "${root}" archive HEAD server/ui-commit.txt | tar -xOf - server/ui-commit.txt`], { encoding: "utf8" }).trim();
  assert.equal(out, "$Format:%H$");
  assert.equal(uiCommitOf(out), "unknown");
});

test("webBuildOf: the page's code by its content; it moves when any file's bytes or name do, not with times", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webbuild-"));
  try {
    fs.mkdirSync(path.join(dir, "places", "work"), { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "<p>a</p>"); fs.writeFileSync(path.join(dir, "places", "work", "plan.mjs"), "export const a = 1;\n");
    const one = webBuildOf(dir);
    assert.match(one, /^[0-9a-f]{16}$/);
    fs.utimesSync(path.join(dir, "index.html"), new Date(0), new Date(0));
    assert.equal(webBuildOf(dir), one, "a touched file with the same bytes is the same build");
    fs.writeFileSync(path.join(dir, ".DS_Store"), "x"); fs.writeFileSync(path.join(dir, "places", "work", ".plan.mjs.swp"), "y");
    assert.equal(webBuildOf(dir), one, "dot-files aren't the page's code");
    fs.writeFileSync(path.join(dir, "places", "work", "plan.mjs"), "export const a = 2;\n");
    const two = webBuildOf(dir); assert.notEqual(two, one);
    fs.renameSync(path.join(dir, "index.html"), path.join(dir, "index2.html"));
    assert.notEqual(webBuildOf(dir), two);
    assert.equal(webBuildOf(path.join(dir, "missing")), "unknown");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
