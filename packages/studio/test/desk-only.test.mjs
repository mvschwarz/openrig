// This Studio has no sign-in: "desk" (the local Studio) is its only mode. A config that names any other mode refuses to start with one
// plain line saying so and how to run it locally; it never runs without the sign-in it was configured for.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, createHost, frontDoorOf, NO_SIGNIN, LOCAL_SOCKET_REFUSED } from "../server/host.mjs";

const HOST = fileURLToPath(new URL("../server/host.mjs", import.meta.url));
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "desk-only-"));
const configAt = (d, c) => { const f = path.join(d, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, daemon: "http://127.0.0.1:9", ...c })); return f; };
const quiet = { log: () => {} };

test("frontDoor unset or desk is the local Studio", () => {
  const d = dir();
  assert.equal(loadConfig(configAt(d, {}), { HOME: d }, quiet).frontDoor, "desk");
  assert.equal(loadConfig(configAt(d, { frontDoor: "desk" }), { HOME: d }, quiet).frontDoor, "desk");
  assert.equal(frontDoorOf(null), "desk");
});

test("any other mode refuses to start, with the plain line", () => {
  const d = dir();
  for (const mode of ["signed-in", "remote", "Desk", ""]) {
    assert.throws(() => loadConfig(configAt(d, { frontDoor: mode }), { HOME: d }, quiet), (e) => e.message.startsWith(NO_SIGNIN) && e.message.includes(JSON.stringify(mode)), mode);
  }
});

test("without a door, a local socket refuses to start: there's no sign-in for it to skip (behind a door: local-socket.test.mjs)", async () => {
  const d = dir();
  assert.throws(() => loadConfig(configAt(d, { localSocket: "~/.studio-ui/local.sock" }), { HOME: d }, quiet), (e) => e.message === LOCAL_SOCKET_REFUSED);
  await assert.rejects(createHost({ port: 0, origins: [], daemon: "http://127.0.0.1:9", localSocket: path.join(d, "s", "local.sock") }), (e) => e.message === LOCAL_SOCKET_REFUSED);
});

test("a host built without loadConfig refuses another mode too", async () => {
  await assert.rejects(createHost({ port: 0, origins: [], daemon: "http://127.0.0.1:9", frontDoor: "remote" }), (e) => e.message.startsWith(NO_SIGNIN));
});

test("the real host stops with one plain line, never a stack and never listening", () => {
  const d = dir();
  const run = (cfg, env = {}) => spawnSync(process.execPath, [HOST, "--config", configAt(d, cfg)], { env: { PATH: process.env.PATH, HOME: d, ...env }, encoding: "utf8", timeout: 20_000 });
  for (const [cfg, env, says] of [[{ frontDoor: "remote" }, {}, 'frontDoor is "remote"']]) {
    const r = run(cfg, env);
    assert.equal(r.status, 1, r.stderr);
    const lines = r.stderr.trim().split("\n");
    assert.equal(lines.length, 1, r.stderr);
    assert.ok(lines[0].startsWith(`studio-ui: ${NO_SIGNIN}`), lines[0]);
    assert.ok(lines[0].includes(says), lines[0]);
    assert.doesNotMatch(r.stdout, /studio-ui: http:/, "it never listened");
  }
});
