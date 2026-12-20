// @ts-check
// Work's "Needs you" row says the same number as the rail's Needs you badge (never
// "Needs you 0" beside the sidebar's "1 waiting" while an agent waits at a prompt). One count, Needs you's own read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SRC = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");

test("Work's Needs you row reads Needs you's own badge count, and keeps Work's own only until it answers", () => {
  assert.ok(SRC.includes('Promise.resolve(ctx.api("/api/places/needs/badge")).catch(() => null).then((x) => { needsBadge = x; drawTree(); })'), "the badge read, beside the other counts");
  assert.ok(SRC.includes('const needsCount = needsBadge && typeof needsBadge.count === "number" && needsBadge.unread !== true ? String(needsBadge.count || "") : null;'));
  assert.ok(SRC.includes('v === "needs-you" && needsCount !== null ? needsCount : t.views[v]'), "the row uses it when known");
});
