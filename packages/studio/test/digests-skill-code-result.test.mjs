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
