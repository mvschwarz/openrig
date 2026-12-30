// A Studio behind a sign-in door: its port refuses a request with no person's sign-in, and its trusted local socket is at
// <home>/.openrig/studio/run/local.sock (not named in its studio-ui.json). The front page's Needs you read goes through that socket.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { studioGet } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const listen = (srv, at) => new Promise((r) => srv.listen(at, () => r(srv)));

test("a port behind a sign-in door (403) reads through Studio's local socket when this user runs one Studio; otherwise the refusal stands", async (t) => {
  const home = fs.mkdtempSync(path.join("/tmp", "dg-")), was = process.env.HOME;
  t.after(() => { process.env.HOME = was; fs.rmSync(home, { recursive: true, force: true }); });
  const door = await listen(http.createServer((_q, res) => { res.statusCode = 403; res.end("{}"); }), 0);
  t.after(() => door.close());
  const port = /** @type {any} */ (door.address()).port;
  process.env.HOME = home;
  await assert.rejects(studioGet("/api/places/needs/items?layer=current", { port, alone: true }), /Studio answered 403/, "no socket: the refusal, as it was");
  fs.mkdirSync(path.join(home, ".openrig", "studio", "run"), { recursive: true });
  const sock = path.join(home, ".openrig", "studio", "run", "local.sock");
  const local = await listen(http.createServer((q, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ items: [{ title: "Connect a chat", path: q.url }] })); }), sock);
  t.after(() => local.close());
  // Several Studios (or not known): the socket could be another Studio's, so the port's refusal stands, as before.
  await assert.rejects(studioGet("/api/places/needs/items?layer=current", { port, alone: false }), /Studio answered 403/, "alone: false");
  await assert.rejects(studioGet("/api/places/needs/items?layer=current", { port }), /Studio answered 403/, "not said: not alone");
  const got = await studioGet("/api/places/needs/items?layer=current", { port, alone: true });
  assert.deepEqual(got, { items: [{ title: "Connect a chat", path: "/api/places/needs/items?layer=current" }] });
  // Both default sockets, in order: the first one's there but answers nothing (a stale file), so the second is read.
  fs.mkdirSync(path.join(home, ".studio-ui"), { recursive: true });
  fs.writeFileSync(path.join(home, ".studio-ui", "local.sock"), "");
  assert.deepEqual(await studioGet("/api/places/needs/items?layer=current", { port, alone: true }), got, "the second socket, after a dead first");
  // Neither answers: the port's own refusal, never a socket's error.
  await new Promise((r) => local.close(r));
  await assert.rejects(studioGet("/api/places/needs/items?layer=current", { port, alone: true }), /Studio answered 403/, "neither socket: the port's refusal");
});

test("this user's Studio hosts are counted from the process list, even when flags name the Studio; none known is 0", async () => {
  const { studioHostsRunning } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const one = "  101 /usr/bin/node /opt/studio/server/host.mjs --config /home/a/studio-ui.json\n  102 /usr/bin/node /opt/other/app.mjs\n";
  assert.equal(studioHostsRunning({ uid: 1, ps: () => one }), 1);
  assert.equal(studioHostsRunning({ uid: 1, ps: () => one + "  103 node /srv/ui2/server/host.mjs --port 9 --config /srv/ui2/c.json\n" }), 2);
  assert.equal(studioHostsRunning({ uid: 1, ps: () => { throw new Error("no ps"); } }), 0);
  assert.equal(studioHostsRunning({ uid: 1, ps: () => "" }), 0);
  // A host started with no --config (npm start) reads studio-ui.json: it's a Studio all the same.
  const plain = "  104 node server/host.mjs\n";
  assert.equal(studioHostsRunning({ uid: 1, ps: () => plain }), 1, "a lone default-config host");
  assert.equal(studioHostsRunning({ uid: 1, ps: () => one + plain }), 2, "one explicit-config host and one default-config host");
  assert.equal(studioHostsRunning({ uid: 1, ps: () => "  105 node /srv/app/server/host.mjsx\n  106 vim server/host.mjs\n" }), 0, "not a host");
});
