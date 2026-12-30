// On a Studio with no bearer, a network agent's opaque id (net:<id>) changed on every restart, so a link to its page, Back
// and a pin broke. The key is kept in the Studio's data folder instead.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { networkIdSeed } from "../server/host.mjs";

test("the key survives a restart (same data folder, same key), is private (0600), and a fresh folder gets its own", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seed-"));
  try {
    const a = networkIdSeed(dir), b = networkIdSeed(dir);
    assert.equal(a.length, 32); assert.ok(a.equals(b), "a restart reads the kept key");
    assert.equal(fs.statSync(path.join(dir, "network-ids.key")).mode & 0o777, 0o600);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "seed-"));
    try { assert.ok(!networkIdSeed(other).equals(a)); } finally { fs.rmSync(other, { recursive: true, force: true }); }
    fs.writeFileSync(path.join(dir, "network-ids.key"), "not a key\n");
    assert.equal(networkIdSeed(dir).length, 32, "a damaged file is replaced");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(networkIdSeed(undefined).length, 32, "no data folder: a key for this start, as before");
});
