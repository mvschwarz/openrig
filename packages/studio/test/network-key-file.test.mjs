// Core's private network key file, read with Core's own rules (studio-reach.mjs readKeyFile): a regular file, this user's only, small,
// {version: 1, token}. Anything else is refused, and the file is never quoted.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readKeyFile } from "../server/studio-reach.mjs";

const KEY = "test-key-0123456789abcdef";
const temps = [];
after(() => { for (const h of temps.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "key-file-")); temps.push(h);
  fs.mkdirSync(path.join(h, "network-secrets", "inst1"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, "network-secrets", "inst1", "key.json"), JSON.stringify({ version: 1, token: KEY }) + "\n", { mode: 0o600 });
  return h;
}

test("readKeyFile: Core's private file only (regular, this user only, {version:1, token})", () => {
  const h = home(), f = path.join(h, "network-secrets", "inst1", "key.json");
  assert.equal(readKeyFile(f), KEY);
  fs.chmodSync(f, 0o644); assert.equal(readKeyFile(f), null, "readable by others: refused");
  fs.chmodSync(f, 0o600); fs.writeFileSync(f, "not json"); assert.equal(readKeyFile(f), null);
  fs.writeFileSync(f, JSON.stringify({ version: 2, token: KEY })); assert.equal(readKeyFile(f), null);
  const l = path.join(h, "link.json"); fs.writeFileSync(f, JSON.stringify({ version: 1, token: KEY })); fs.symlinkSync(f, l); assert.equal(readKeyFile(l), null, "a link: refused");
  assert.equal(readKeyFile(path.join(h, "absent.json")), null);
});
