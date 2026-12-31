// code-result.mjs writes into a folder people can open in Studio's Files: no credentials in the repo it names, and no path
// outside the code-results folder from a crafted tag.
import test from "node:test";
import assert from "node:assert/strict";
import { cleanRepo, plainSegment } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/code-result.mjs";

test("an origin URL loses its user, password, query and fragment; an scp-style origin is kept as it is", () => {
  assert.equal(cleanRepo("https://x-access-token:ghs_SECRET@github.com/demo/app.git"), "https://github.com/demo/app.git");
  assert.equal(cleanRepo("https://someone@github.com/demo/app.git?token=abc#frag"), "https://github.com/demo/app.git");
  assert.equal(cleanRepo("ssh://git:pw@example.com:2222/demo/app.git"), "ssh://example.com:2222/demo/app.git");
  assert.equal(cleanRepo("git@github.com:demo/app.git"), "git@github.com:demo/app.git");
  assert.equal(cleanRepo("https://github.com/demo/app.git"), "https://github.com/demo/app.git");
  assert.doesNotMatch(cleanRepo("https://u:p@h.example/x"), /u:p|@/);
});

test("project, slice and row id must each be one plain path segment", () => {
  for (const ok of ["my-project", "07-launch-page", "qitem-20300114074027-0123456789abcdef", "v1.2_x"]) assert.ok(plainSegment(ok), ok);
  for (const bad of ["..", "../x", "a/b", "/abs", ".hidden", "a..b", "", "a b", "x\\y", "a".repeat(161), null, undefined]) assert.ok(!plainSegment(bad), String(bad));
});

test("the tests flags become the manifest's tests record: counts, the command and failing names, with the time; nothing without them", async () => {
  const { testsFrom } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/code-result.mjs");
  const opt = (o) => (n) => o[n] ?? null;
  const at = () => "2026-12-25T06:34:00.000Z";
  assert.equal(testsFrom(opt({}), at), null);
  assert.deepEqual(testsFrom(opt({ "--tests-passed": "480", "--tests-failed": "1", "--tests-skipped": "4", "--tests-command": "npm test", "--tests-failing": "adds an item, lists items" }), at),
    { passed: 480, failed: 1, skipped: 4, command: "npm test", failing: ["adds an item", "lists items"], at: "2026-12-25T06:34:00.000Z" });
  for (const bad of [{ "--tests-passed": "3" }, { "--tests-passed": "-1", "--tests-failed": "0" }, { "--tests-passed": "1.5", "--tests-failed": "0" },
    { "--tests-passed": "1", "--tests-failed": "0", "--tests-command": "x".repeat(201) }, { "--tests-passed": "1", "--tests-failed": "0", "--tests-failing": Array(21).fill("t").join(",") }])
    assert.throws(() => testsFrom(opt(bad), at), /tests/, JSON.stringify(bad));
});

test("the closing answer links the change in Studio, its repo written as the Press writes it", async () => {
  const { changeHref } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/code-result.mjs");
  const b = "a".repeat(40), r = "b".repeat(40);
  assert.equal(changeHref("https://github.com/demo/app.git", b, r), `/work/change/github.com/demo/app@${b}..${r}`);
  assert.equal(changeHref("https://gitlab.com/demo/app.git", b, r), `/work/change/gitlab.com/demo/app@${b}..${r}`);
  assert.equal(changeHref("ssh://example.com:2222/demo/app.git", b, r), `/work/change/example.com/demo/app@${b}..${r}`, "an ssh remote");
  assert.equal(changeHref("/home/me/work/pantry", b, r), `/work/change/pantry@${b}..${r}`);
  assert.equal(changeHref("/work/my app#1", b, r), `/work/change/my-app-1@${b}..${r}`, "a local name with a space or # becomes route-safe");
  const { changeLink } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  for (const repo of ["https://github.com/demo/app.git", "/home/me/work/pantry", "/work/my app#1"])
    assert.equal(changeHref(repo, b, r), `/work/change/${changeLink({ repo, base: b, revision: r }).target}`, "the same target the Press uses");
});
