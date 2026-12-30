// One Studio source. Two copies of the Studio are kept in step until they converge into one, Core's packages/studio. Meanwhile the
// files the two copies share byte for byte are listed in parity/studio-parity.json. Where the manifest says blocking (the copy that ports
// changes into Core), a change to one of them is red until it's recorded with `node scripts/studio-parity.mjs --pend <path>`, ported and
// the manifest regenerated, or listed "deliberate" (with why). In Core it's a note for a maintainer and never fails a contributor's
// change; a release runs it with STUDIO_PARITY_STRICT=1. This test is the same file in both copies.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL("parity/studio-parity.json", root), "utf8"));
const sha = (/** @type {string} */ p) => crypto.createHash("sha256").update(fs.readFileSync(new URL(p, root))).digest("hex");

const blocking = manifest.blocking === true || process.env.STUDIO_PARITY_STRICT === "1";

test("every file the two Studios share byte for byte is still the shared copy (or it's listed pending or deliberate)", (t) => {
  /** @type {string[]} */ const drifted = [], gone = [], unreadable = [];
  for (const [p, h] of Object.entries(manifest.equal)) {
    if (!fs.existsSync(new URL(p, root))) { gone.push(p); continue; }
    // A file that's there but can't be read (its permissions) is said as one that can't be checked, never a failure of the run itself.
    try { if (sha(p) !== h) drifted.push(p); } catch { unreadable.push(p); }
  }
  if (!blocking && (drifted.length || gone.length || unreadable.length)) {
    t.diagnostic(`These files are kept in step with OpenRig's hosted Studio. A maintainer will port your change; no action is needed:\n  ${[...drifted, ...gone, ...unreadable].join("\n  ")}`);
    return;
  }
  assert.deepEqual(unreadable, [], `couldn't be read here, so they can't be checked:\n  ${unreadable.join("\n  ")}`);
  assert.deepEqual(drifted, [], `changed here, and shared byte for byte with the other copy of the Studio. Record the change with \`node scripts/studio-parity.mjs --pend ${drifted.join(" ")}\` (it's brought across to the other copy later):\n  ${drifted.join("\n  ")}`);
  assert.deepEqual(gone, [], `removed here, and shared with the other copy of the Studio. Record it with \`node scripts/studio-parity.mjs --pend ${gone.join(" ")}\`:\n  ${gone.join("\n  ")}`);
});

test("the manifest's three lists don't overlap, and every deliberate entry says why", () => {
  const pending = manifest.pending ?? {}, e = new Set(Object.keys(manifest.equal)), p = Object.keys(pending), d = Object.keys(manifest.deliberate);
  assert.deepEqual(p.filter((x) => e.has(x)), [], "pending and equal");
  assert.deepEqual(d.filter((x) => e.has(x) || Object.prototype.hasOwnProperty.call(pending, x)), [], "deliberate and another list");
  for (const [x, v] of Object.entries(manifest.deliberate)) assert.ok(typeof v?.why === "string" && v.why.trim(), `${x}: why it stays different`);
  assert.deepEqual(manifest.counts, { equal: e.size, ...(manifest.pending ? { pending: p.length } : {}), deliberate: d.length });
});
