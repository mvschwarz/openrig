// Pictures sent with a message (web/places/agents/pictures.mjs and the host's /api/studio/agents/<id>/picture): the message carries each
// picture's path, the thread draws a message's own picture paths as the pictures, and the host saves (type: false) and reads them back
// through Core's image route with the bearer the page never sees.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { picturesOf, withPictures, bindPictureRecords } from "../web/places/agents/pictures.mjs";
import { createHost } from "../server/host.mjs";

const P1 = "/home/ana/.openrig/uploads/lead@team/pasted-20260101T120000-abc123.png";
const P2 = "/home/ana/.openrig/uploads/lead@team/pasted-20260101T120001-def456.jpg";

test("a message carries its words, then each picture's path on its own line; the thread reads them back as pictures", () => {
  assert.equal(withPictures("What's wrong here?", [P1, P2]), `What's wrong here?\n\n${P1}\n${P2}`);
  assert.equal(withPictures("", [P1]), P1, "a picture alone");
  assert.equal(withPictures("words", []), "words");
  assert.deepEqual(picturesOf(`What's wrong here?\n\n${P1}\n${P2}`), { words: "What's wrong here?", names: ["pasted-20260101T120000-abc123.png", "pasted-20260101T120001-def456.jpg"] });
  assert.deepEqual(picturesOf(P1), { words: "", names: ["pasted-20260101T120000-abc123.png"] });
  // Anything else stays words: a path that isn't one Core's image route made, a picture named in a sentence's middle word, a file elsewhere.
  // The seat's working folder (Core saves there now), with a space in it: a line of its own is a picture; the same path inside a sentence isn't.
  const W = "/home/ana/My Project/.openrig/uploads/pasted-20260101T120002-ghi789.png";
  assert.deepEqual(picturesOf(`Look\n\n${W}`), { words: "Look", names: ["pasted-20260101T120002-ghi789.png"] });
  assert.deepEqual(picturesOf(`C:\\Users\\ana\\proj\\.openrig\\uploads\\pasted-20260101T120003-jkl012.webp`).names, ["pasted-20260101T120003-jkl012.webp"], "a Windows path");
  for (const t of ["see /home/ana/shots/screen.png", "/home/ana/.openrig/uploads/lead@team/notes.txt", "pasted-20260101T120000-abc123.png", "x/uploads/a/pasted-1.png", `see ${P1} here`])
    assert.deepEqual(picturesOf(t), { words: t, names: [] }, t);
});

test("the host saves a picture for the conversation through Core's image route (type: false), and reads a saved one back by its name", async (t) => {
  const AGENTS = [{ key: "agent-aaa", seat: "lead@team", name: "Lead", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
  const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [403, {}]) };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url); calls.push([init.method ?? "GET", u, init.headers?.authorization ?? null, init.body ? JSON.parse(init.body) : null]);
    if (/\/image$/.test(u)) return new Response(JSON.stringify({ ok: true, saved: true, path: P1, type: "image/png", bytes: 40 }), { status: 200, headers: { "content-type": "application/json" } });
    if (/\/image\/pasted-/.test(u)) return new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { "content-type": "image/png" } });
    return fetch(url, init);
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "core-bearer", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [] };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const save = await fetch(`${base}/api/studio/agents/lead%40team/picture`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ data: "iVBORw0KGgo=" }) });
  const saved = await save.json();
  assert.equal(save.status, 200, JSON.stringify(saved)); assert.equal(saved.path, P1); assert.equal(saved.name, "pasted-20260101T120000-abc123.png");
  const post = calls.find((c) => c[0] === "POST" && /\/image$/.test(c[1]));
  assert.deepEqual(post?.[3], { data: "iVBORw0KGgo=", type: false }, "saved, never typed"); assert.equal(post?.[2], "Bearer core-bearer");
  const read = await fetch(`${base}/api/studio/agents/lead%40team/picture/pasted-20260101T120000-abc123.png`);
  assert.equal(read.status, 200); assert.equal(read.headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${base}/api/studio/agents/lead%40team/picture/..%2Fsecret.png`)).status, 404, "only a name Core's route makes");
});

test("a pathless Claude picture record retires its send by recorded words", async () => {
  const { recordedWords, imageTokens, withPictures } = await import("../web/places/agents/pictures.mjs");
  const { echoCount, echoArrived } = await import("../web/places/agents/index.mjs");
  const path = "/home/x/.openrig/uploads/lead@team/pasted-20260101T134522-qhvvjn.png";
  const sent = withPictures("What does this picture show?\nOne line.", [path]);
  assert.equal(recordedWords(sent), "What does this picture show? One line.");
  assert.equal(recordedWords("[Image #2] What does this picture show? One line."), "What does this picture show? One line.");
  assert.equal(imageTokens("[Image #2] [Image #3] hi"), 2);
  assert.equal(imageTokens("no pictures"), 0);
  const before = echoCount([], sent);
  assert.equal(echoArrived([{ from: "me", text: "[Image #2] What does this picture show? One line." }], { text: sent, before }), true, "pathless Claude records retire the send by its words");
  assert.equal(echoArrived([{ from: "me", text: `What does this picture show?\nOne line.\n\n${path}` }], { text: sent, before }), true, "a runtime that keeps the path counts");
  assert.equal(echoArrived([{ from: "me", text: "something else" }], { text: sent, before }), false);
});

// a network message's picture reaches the network module whole (the body cap fits the hub's 2 MiB
// as base64), and one past that bound is refused plainly.
test("the host's network send takes a picture up to the hub's 2 MiB and hands it to the network module; past that, refused", async (t) => {
  let got = null;
  const network = { send: async (id, opts) => { got = { id, ...opts }; return { ok: true, id: "qitem-20260101000000-0123456789abcdef" }; } };
  const cfg = { port: 0, daemon: "http://127.0.0.1:1", bearer: "b", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [] };
  const h = await createHost(cfg, { network, fetchImpl: async () => new Response("{}", { status: 404 }) }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const post = (picture) => fetch(`${base}/api/studio/network/a1/requests`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ text: "Look", picture }) });
  const data = "A".repeat(2_000_000);   // about 1.5 MB of picture, as base64: past the old 64 KiB body cap
  const ok = await post({ name: "screen.png", mimeType: "image/png", data });
  assert.equal(ok.status, 200, await ok.text());
  assert.equal(got?.picture?.data.length, data.length, "the whole picture reached the network module");
  assert.equal(got.text, "Look");
  got = null;
  const big = await post({ name: "huge.png", mimeType: "image/png", data: "A".repeat(2_900_000) });
  assert.ok(big.status === 400 || big.status === 413, String(big.status));
  assert.equal(got, null, "nothing went to the network");
});

// another machine's picture counts as saved only when home's Core says it reached THAT machine (host): a home
// Core that ignored ?host= saved it here, where that agent can't open it. A probe that couldn't ask says the picture didn't reach.
test("a paired agent's picture: accepted only when the save names that machine; else refused as older (here, or as that machine's daemon says)", async (t) => {
  const AGENTS2 = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
  const chat = { handle: async (req, verb) => (verb === "roster" ? [200, { groups: [{ agents: AGENTS2 }] }] : [200, { messages: [] }]) };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }),
    terminalSeat: async (_d, id, seat) => (id === "peer" && seat === "work-builder@peerwork" ? { ok: true, machine: { id: "peer", name: "peerwork" }, seat } : { ok: false, status: 404 }) };
  let saveAnswer = null, probeStatus = 404, postAnswer = null; const posts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (/\/image\/pasted-00000000T000000-none\.png/.test(u)) return new Response(JSON.stringify({ error: "image_not_found" }), { status: probeStatus, headers: { "content-type": "application/json" } });
    if (/\/image\?host=peer$/.test(u) && init.method === "POST") { posts.push(u); return postAnswer ? new Response(JSON.stringify(postAnswer.body), { status: postAnswer.status, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify(saveAnswer), { status: 200, headers: { "content-type": "application/json" } }); }
    return new Response("{}", { status: 404 });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "b", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const send = () => fetch(`${base}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/picture`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ data: "iVBORw0KGgo=" }) });
  saveAnswer = { ok: true, saved: true, path: "/peer/work/.openrig/uploads/pasted-20260101T120000-abc123.png", host: "peer" };
  const ok = await send(); const okBody = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(okBody)); assert.equal(okBody.name, "pasted-20260101T120000-abc123.png");
  saveAnswer = { ok: true, saved: true, path: "/home/here/.openrig/uploads/pasted-20260101T120000-abc123.png" };   // home ignored ?host=
  const here = await send(); const hereBody = await here.json();
  assert.equal(here.status, 409); assert.match(hereBody.why, /can't take a picture with a message yet/);
  // Home's daemon checks that machine itself (an older Core there would type the path): its refusal is said as an older machine.
  saveAnswer = null; postAnswer = { status: 404, body: { error: "image_route_unsupported", hostId: "peer" } };
  const older = await send(); const olderBody = await older.json();
  assert.equal(older.status, 404); assert.match(olderBody.why, /can't take a picture with a message yet/, olderBody.why);
});

// A message of pictures alone matches by its full saved paths, never by
// the empty words every message of the person's ends with.
test("a picture-only message is matched by its pictures, never by its empty words", async () => {
  const { echoCount } = await import("../web/places/agents/index.mjs");
  const mine = (text) => ({ from: "me", text });
  const sent = P1;   // the path alone
  assert.equal(echoCount([mine("Hello there"), mine("Another message")], sent), 0, "words-only messages never count");
  assert.equal(echoCount([mine(P1)], sent), 1, "its own path: arrived");
  assert.equal(echoCount([mine(P2)], sent), 0, "another picture's path: not this one");
  assert.equal(echoCount([mine("[Image #1]")], sent), 1, "a pathless image-only copy retires its send");
  assert.equal(echoCount([mine("[Image #1] [Image #2]")], sent), 0, "a copy with two pictures isn't this one-picture message");
});

test("Codex's copy of a picture-only message (<image name=[Image #1] path=\"…\"> … </image> [Image #1]) is that picture, with no words", async () => {
  const { picturesOf, recordedWords, withPictures } = await import("../web/places/agents/pictures.mjs");
  const path = "/home/x/.openrig/uploads/dev@team/pasted-20260101T202119-4tdhps.png";
  const codex = `<image name=[Image #1] path="${path}"> </image> [Image #1]`;
  assert.deepEqual(picturesOf(codex), { words: "", names: ["pasted-20260101T202119-4tdhps.png"] });
  assert.equal(recordedWords(codex), "");
  assert.equal(recordedWords(codex), recordedWords(withPictures("", [path])), "the sent message and Codex's copy are the same message");
  assert.deepEqual(picturesOf(`<image name=[Image #1] path="/etc/passwd"> </image>`).names, [], "a tag whose path isn't a picture Core saved shows no picture");
  // ...and is said as a picture, never as its tag and local path.
  const other = picturesOf(`Look <image name=[Image #1] path="/Users/me/Desktop/plan.png"> </image> [Image #1]`);
  assert.equal(other.words, "Look a picture"); assert.doesNotMatch(other.words, /plan\.png|<image|\[Image/);
  // One saved picture and one other in the same message: the saved one is drawn, the other said as a picture; no tag or path shows.
  const mixed = picturesOf(`see <image name=[Image #1] path="${path}"> </image> [Image #1] and <image name=[Image #2] path="/tmp/x.png"> </image> [Image #2]`);
  assert.equal(mixed.names.length, 1); assert.equal(mixed.words.replace(/\s+/g, " "), "see and a picture"); assert.doesNotMatch(mixed.words, /x\.png|<image|\[Image/);
});

test("words typed while a message's pictures save stay, and the sent words before them go (never left to be sent twice)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /else if \(!signal\.aborted && sentDraft && boxWas !== null && form\.text\.value\.startsWith\(sentDraft\)\) \{\n\s*const rest = form\.text\.value\.slice\(sentDraft\.length\)\.replace\(\/\^\\s\+\/, ""\);/);
});

test("terminal pictures distinguish a refused paste from unconfirmed typing", async (t) => {
  const path = P1;
  let uncertain = true;
  const agents = [{ key: "agent-aaa", seat: "lead@team", name: "Lead", runtime: "claude-code", available: true, state: "running" }];
  const chat = { handle: async (req, verb) => req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents }] }] : [403, {}] };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "fixture-bearer", terminalWs: true, workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [] };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: async () => new Response(JSON.stringify({ error: uncertain ? "image_delivery_unconfirmed" : "image_not_delivered", path, unconfirmed: uncertain, inputIssued: uncertain }), { status: 409, headers: { "content-type": "application/json" } }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const send = () => fetch(`${base}/api/studio/agents/lead%40team/terminal-image`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ data: "iVBORw0KGgo=" }) });
  const first = await send(), out = await first.json(); assert.equal(first.status, 409); assert.equal(out.unconfirmed, true);
  assert.match(out.why, /wasn't confirmed/); assert.match(out.why, /Check the terminal/); assert.equal(out.path, path);
  uncertain = false;
  const second = await send(), refused = await second.json(); assert.equal(second.status, 409);
  assert.match(refused.why, /couldn't be typed/); assert.notEqual(refused.unconfirmed, true);
});

test("a lost or unreadable terminal-picture response stays unconfirmed after Core may have typed", async (t) => {
  let mode = "lost", issued = 0;
  const agents = [{ key: "agent-aaa", seat: "lead@team", name: "Lead", runtime: "claude-code", available: true, state: "running" }];
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents }] }] : [403, {}] };
  const cfg = { port: 0, daemon: "http://daemon.invalid", terminalWs: true, workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [] };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: async () => {
    issued++;
    if (mode === "lost") throw new Error("response lost after typing");
    return new Response("not JSON", { status: 200 });
  } });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  for (mode of ["lost", "unreadable"]) {
    const r = await fetch(`${base}/api/studio/agents/lead%40team/terminal-image`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ data: "iVBORw0KGgo=" }) });
    const out = await r.json();
    assert.equal(r.status, 409, mode); assert.equal(out.unconfirmed, true, mode);
    assert.match(out.why, /Check the terminal before trying again/);
    assert.doesNotMatch(out.why, /didn't reach|was saved/);
    assert.equal(out.path, undefined, "no saved path was received, so none is invented");
  }
  assert.equal(issued, 2);
});

test("recorded picture associations require shared file identity in the native record", () => {
  const scope = "conversation-one", names1 = picturesOf(P1).names, names2 = picturesOf(P2).names;
  const row = (id, text) => ({ id, from: "me", text });
  const send = (path, phase = "sent", place = scope) => ({ scope: place, names: picturesOf(path).names, text: withPictures("Look", [path]), phase });
  const one = row("one", withPictures("Look", [P1])), two = row("two", withPictures("Look", [P2]));
  const a = bindPictureRecords([one], [send(P1)], scope, []);
  assert.deepEqual(a, [{ scope, id: "one", names: names1, recordPath: true }]);
  const b = bindPictureRecords([one, two], [send(P1), send(P2)], scope, a);
  assert.deepEqual(b.map((x) => [x.id, x.names]), [["one", names1], ["two", names2]], "same caption, each actual file identity");
  assert.deepEqual(bindPictureRecords([two], [send(P2, "failed")], scope, a), a, "refused sends don't establish a binding");
  assert.deepEqual(bindPictureRecords([two], [send(P2)], "other-record", []), [], "record scope is part of identity");
  assert.deepEqual(bindPictureRecords([row("same-basename", P1.replace("/home/ana/", "/other/"))], [send(P1)], scope, []), [], "the full saved path must match, not just its basename");
  assert.deepEqual(bindPictureRecords([row(undefined, P1)], [send(P1)], scope, []), [], "no stable native id");
  assert.deepEqual(bindPictureRecords([row("unknown", "[Image #1] Look")], [send(P1)], scope, []), [], "caption and tokens are not file identity");
  assert.deepEqual(bindPictureRecords([row("one", "[Image #1] Look")], [send(P1)], scope, a), a, "an existing proven native occurrence stays its own");
  assert.deepEqual(bindPictureRecords([row("alone", P1)], [send(P1)], scope, []).map((x) => x.id), ["alone"], "image-only records with their own path");
});

test("a competing origin's same-caption picture cannot acquire an unconfirmed send's image", () => {
  const scope = "one-record", at = Date.parse("2027-01-01T10:00:00Z");
  const own = { scope, text: withPictures("Look", [P1]), names: picturesOf(P1).names, at, seen: ["old"], after: "old", phase: "unconfirmed" };
  const old = { id: "old", from: "agent", text: "Ready", at: new Date(at - 1000).toISOString() };
  // This person's terminal/other tab sent B. Nothing in its token-only row identifies A's saved file.
  const other = { id: "native-B", from: "me", text: "[Image #1] Look", at: new Date(at + 2000).toISOString() };
  const bindings = bindPictureRecords([old, other], [own], scope, []);
  assert.equal(bindings.some((b) => b.id === other.id), false, "B must remain Picture, never A");
  assert.deepEqual(bindPictureRecords([old, other], [own], scope, [{ scope, id: other.id, names: own.names }]), [], "a previous inferred binding is not trusted after return");
});

test("an accepted send's delayed record never establishes ownership of an earlier competing row", () => {
  const scope = "one-record", at = Date.parse("2027-01-01T10:00:00Z");
  const own = { scope, text: withPictures("Look", [P1]), names: picturesOf(P1).names, at, seen: ["old"], after: "old", phase: "sent" };
  const old = { id: "old", from: "agent", text: "Ready", at: new Date(at - 1000).toISOString() };
  const other = { id: "native-B", from: "me", text: "[Image #1] Look", at: new Date(at + 2000).toISOString() };
  const first = bindPictureRecords([old, other], [own], scope, []);
  assert.deepEqual(first, [], "acceptance is not the native record's shared identity");
  const later = { id: "native-A", from: "me", text: "[Image #1] Look", at: new Date(at + 3000).toISOString() };
  assert.deepEqual(bindPictureRecords([old, other, later], [own], scope, first), [], "a later read cannot cement a guess");
  const proven = bindPictureRecords([old, other, { ...later, text: own.text }], [own], scope, first);
  assert.deepEqual(proven, [{ scope, id: later.id, names: own.names, recordPath: true }], "its own path establishes A, never B");
  assert.deepEqual(bindPictureRecords([old, other, later], [own], scope, proven), proven, "the proven occurrence survives later token-only reading");
});


test("path-bearing picture records must keep their saved paths; refused sends remain retryable", async () => {
  const { echoCount, echoArrived } = await import("../web/places/agents/index.mjs");
  const sent = withPictures("Same caption", [P1]);
  const other = withPictures("Same caption", [P2]);
  const elsewhere = withPictures("Same caption", [P1.replace("/home/ana", "/home/other")]);
  for (const text of [other, elsewhere]) {
    assert.equal(echoCount([{ from: "me", text }], sent), 0, text);
    assert.equal(echoCount([{ from: "me", text: text.replace("Same caption", "") }], P1), 0);
  }
  const own = [{ from: "me", text: sent }];
  assert.equal(echoArrived(own, { text: sent, before: 0, phase: "unconfirmed" }), true);
  assert.equal(echoCount([{ from: "me", text: `<image name=[Image #1] path="${P1}"> </image> [Image #1] Same caption` }], sent), 1, "Codex's complete saved path confirms its own picture");
  assert.equal(echoArrived(own, { text: sent, before: 0, phase: "failed" }), false);
  assert.equal(echoArrived([{ from: "me", text: "About this item\nPlain words" }], { text: "Plain words", before: 0 }), true);
});


test("terminal image typing rechecks the no-shell policy before Core receives bytes", async (t) => {
  let front = "claude", posted = 0, psKnown = true;
  const agents = [{ key: "agent-aaa", seat: "lead@team", name: "Lead", runtime: "claude-code", available: true, state: "running" }];
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents }] }] : [403, {}] };
  const cfg = { port: 0, daemon: "http://daemon.invalid", terminalWs: true, noShell: true, paneCommand: async () => front, workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [] };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: async (url, init = {}) => {
    if (init.method === "POST" && String(url).endsWith("/image")) { posted++; return Response.json({ delivered: true, path: P1 }); }
    if (String(url).endsWith("/api/ps")) return Response.json(psKnown ? [{ logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "claude-code", sessionStatus: "running", startupStatus: "ready" }] : []);
    return Response.json({}, { status: 404 });
  } });
  const server = http.createServer(h); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const send = () => fetch(`${base}/api/studio/agents/lead%40team/terminal-image`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ data: "iVBORw0KGgo=" }) });
  assert.equal((await send()).status, 200); assert.equal(posted, 1);
  front = "zsh"; assert.equal((await send()).status, 409); assert.equal(posted, 1, "fresh pane check, without waiting for cache expiry");
  front = null; psKnown = false; assert.equal((await send()).status, 409); assert.equal(posted, 1, "unknown fails closed");
});


test("pathless records retire confirmed and unconfirmed picture echoes, keeping before and failed guards", async () => {
  const { echoCount, echoArrived } = await import("../web/places/agents/index.mjs");
  const sent = withPictures("Look", [P1]), row = { from: "me", text: "[Image #2] Look" };
  for (const phase of ["sent", "unconfirmed"]) {
    const before = echoCount([row], sent);
    assert.equal(echoArrived([row], { text: sent, before, phase }), false, "an earlier copy alone cannot retire a new send");
    assert.equal(echoArrived([row, { ...row, id: "new-copy" }], { text: sent, before, phase }), true, phase);
    assert.equal(echoArrived([{ from: "me", text: withPictures("Look", [P2]) }], { text: sent, before: 0, phase }), false, "different saved paths never retire it");
    assert.equal(echoArrived([{ from: "me", text: "[Image #1]" }], { text: P1, before: 0, phase }), true, "picture alone");
    assert.equal(echoArrived([{ from: "me", text: "[Image #1] [Image #2]" }], { text: P1, before: 0, phase }), false, "different image count");
  }
  assert.equal(echoArrived([row], { text: sent, before: 0, phase: "failed" }), false);
});
