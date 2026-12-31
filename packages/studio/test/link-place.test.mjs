// Link your machines into one Studio (server/places/link.mjs + host.mjs linkStart/linkDecide): Core's own
// pairing, decided on the machine being linked. Home starts it and polls; the target lists the request and decides; a personal computer
// can't be approved without the person's "I understand" (the server's rule, not only the page's); the terminal line is true only with
// this machine's own terminal token (daemon.json's record, confirmed by /healthz's pid).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLink, linkUrl, idOf, bearerChecks, WORDS, withCorePort, CORE_PORTS, hasPort } from "../server/places/link.mjs";
import { forgetSlot, forgetTpl, linkForm, dialForm, linkMachine, acceptLine, incomingLinks, dialMachine } from "../web/places/agents/link.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const PAIR = "3f2b1c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
function world({ get = async () => ({ status: 404, body: null }), post = async () => ({ status: 200, body: {} }), platform = "linux", files = {}, writes = true, workspace = "Maya", viewer: viewerIn, removeFile = async () => {}, fetchImpl = async () => { throw new Error("no network in tests"); } } = {}) {
  const posts = [], gets = [], written = {}, removed = [], logged = [];
  const daemon = { get: async (p) => { gets.push(p); return get(p); }, post: async (p, b) => { posts.push([p, b]); return post(p, b); } };
  const handle = createLink({ log: (line) => logged.push(line), fetchImpl, platform, removeFile: async (f) => { removed.push(f); return removeFile(f); }, readText: async (f) => { if (f in written) return written[f]; if (f in files) return files[f]; throw new Error("ENOENT"); }, writeText: async (f, t) => { written[f] = t; } });
  const cfg = { writes, dataDir: "/data", openrigHome: "/orh", workspace };   // a string, as host.mjs keeps it (an object here hid "A Studio")
  const viewer = viewerIn === undefined ? { actorEntityId: "maya" } : viewerIn;   // a person with their own record, unless a test says otherwise
  const call = async (p, { method = "GET", body } = {}) => {
    let out = null;
    await handle({ method, headers: { host: "maya.openrig.ai" } }, null, { path: p, daemon, viewer, cfg, readBody: async () => (body === undefined ? "" : JSON.stringify(body)), json: (status, b) => { out = { status, body: b }; } });
    return out;
  };
  return { call, posts, gets, written, removed, logged };
}

test("the address: an http(s) origin or a bare host[:port]; never a path, credentials or query; the host id as Core derives it", () => {
  assert.equal(linkUrl("mac-mini"), "http://mac-mini");
  assert.equal(linkUrl("http://100.101.102.103:7433"), "http://100.101.102.103:7433");
  assert.equal(linkUrl("https://mac.example.ts.net"), "https://mac.example.ts.net");
  for (const bad of ["", "http://u:p@mac", "http://mac/api", "http://mac?x=1", "ftp://mac", "mac mini"]) assert.equal(linkUrl(bad), null, bad);
  assert.equal(idOf("http://mac-mini.example.ts.net:7433"), "mac-mini");
  // an IP address is the id whole; its first label made every tailnet address "100", so a second machine collided.
  assert.equal(idOf("http://100.101.102.103:7433"), "100-101-102-103");
  assert.notEqual(idOf("http://100.101.102.104:7433"), idOf("http://100.101.102.103:7433"));
  assert.equal(idOf("http://[fd7a:115c:a1e0::1]:7433"), "fd7a-115c-a1e0--1");
});

test("home starts a link with Core's own pairing: exactly { url, id, requester }; the code and the machine come back; never a credential", async () => {
  const w = world({ post: async () => ({ status: 200, body: { pairId: PAIR, code: "123456", token: "SHOULD-NOT-PASS" } }) });
  const r = await w.call("/start", { method: "POST", body: { url: "mac-mini.example.ts.net:7433" } });
  assert.deepEqual(r, { status: 200, body: { ok: true, pairId: PAIR, code: "123456", machine: "mac-mini.example.ts.net", id: "mac-mini" } });
  assert.deepEqual(w.posts, [["/api/hosts/pair", { url: "http://mac-mini.example.ts.net:7433", id: "mac-mini", requester: "Maya's Studio (maya.openrig.ai)" }]]);
});

test("home: the requester is this Studio by the name it shows, from the config as host.mjs keeps it (a string); none -> A Studio", async () => {
  const named = world({ post: async () => ({ status: 200, body: { pairId: PAIR, code: "123456" } }) });
  await named.call("/start", { method: "POST", body: { url: "mac" } });
  assert.equal(named.posts[0][1].requester, "Maya's Studio (maya.openrig.ai)");
  const none = world({ workspace: "", post: async () => ({ status: 200, body: { pairId: PAIR, code: "123456" } }) });
  await none.call("/start", { method: "POST", body: { url: "mac" } });
  assert.equal(none.posts[0][1].requester, "A Studio (maya.openrig.ai)");
});

test("home: Core's refusals in plain words with one next step; a bad address or writes off never reach Core", async () => {
  const cases = [[{ status: 409, body: { error: "pair_target_no_bearer" } }, WORDS.noBearer("mac")], [{ status: 409, body: { error: "pair_human_required" } }, WORDS.noPerson("mac")],
    [{ status: 502, body: { error: "pair_target_unreachable" } }, WORDS.unreachable("mac")], [{ status: 404, body: null }, WORDS.older], [{ status: 500, body: { error: "x" } }, WORDS.notNow]];
  for (const [answer, why] of cases) assert.equal((await world({ post: async () => answer }).call("/start", { method: "POST", body: { url: "mac" } })).body.why, why, why);
  const bad = world(); assert.equal((await bad.call("/start", { method: "POST", body: { url: "http://mac/x" } })).status, 400); assert.equal(bad.posts.length, 0);
  const off = world({ writes: false }); assert.equal((await off.call("/start", { method: "POST", body: { url: "mac" } })).body.why, WORDS.noWrites); assert.equal(off.posts.length, 0);
});

test("home polls Core's own link: pending with its code, approved, denied, expired; a target that didn't answer one poll is still pending", async () => {
  for (const [answer, want] of [[{ status: 200, body: { status: "pending", code: "123456" } }, { ok: true, status: "pending", code: "123456" }],
    [{ status: 200, body: { status: "approved" } }, { ok: true, status: "approved" }], [{ status: 200, body: { status: "denied" } }, { ok: true, status: "denied" }],
    [{ status: 200, body: { status: "expired" } }, { ok: true, status: "expired" }], [{ status: 502, body: { error: "pair_target_unreachable" } }, { ok: true, status: "pending", unreachable: true }]]) {
    const w = world({ get: async () => answer });
    assert.deepEqual((await w.call(`/status/${PAIR}`)).body, want); assert.deepEqual(w.gets, [`/api/hosts/pair/${PAIR}`]);
  }
  const w = world(); assert.equal((await w.call("/status/../../etc")).status, 404); assert.equal(w.gets.length, 0, "only a pair id reaches Core");
});

const pending = { requests: [{ code: "654321", requester: "Maya's Studio (maya.openrig.ai)", createdAt: "2026-12-05T07:00:00Z", expiresAt: "2026-12-05T07:10:00Z", status: "pending", approvalQitemId: "qitem-20261205070000-abcdef" }] };
const target = (extra = {}) => ({ get: async (p) => p === "/api/hosts/pair-requests" ? { status: 200, body: pending } : p === "/api/hosts" ? { status: 200, body: { ownName: "Mac mini" } } : p === "/healthz" ? { status: 200, body: { pid: 42 } } : { status: 404 }, ...extra });

test("the target lists the request with this machine's facts: a desktop is personal unless marked a server; the terminal line follows the real check", async () => {
  const mac = world({ ...target(), workspace: "", platform: "darwin", files: { "/orh/daemon.json": JSON.stringify({ pid: 42, bearerChecks: { operator: "configured", terminal: "absent" } }) } });
  const r = await mac.call("/requests");
  assert.deepEqual(r.body.here, { name: "Mac mini", personal: true, desktop: true, server: false, writes: true, terminalSeparate: false });
  assert.deepEqual(r.body.requests, [{ code: "654321", requester: "Maya's Studio (maya.openrig.ai)", createdAt: "2026-12-05T07:00:00Z", expiresAt: "2026-12-05T07:10:00Z", status: "pending", request: "qitem-20261205070000-abcdef" }]);
  const own = world({ ...target(), workspace: "", platform: "linux", files: { "/orh/daemon.json": JSON.stringify({ pid: 42, bearerChecks: { operator: "configured", terminal: "configured" } }) } });
  assert.deepEqual((await own.call("/requests")).body.here, { name: "Mac mini", personal: false, desktop: false, server: false, writes: true, terminalSeparate: true }, "a server with its own terminal token");
  const stale = world({ ...target(), files: { "/orh/daemon.json": JSON.stringify({ pid: 7, bearerChecks: { operator: "configured", terminal: "configured" } }) } });
  assert.equal((await stale.call("/requests")).body.here.terminalSeparate, false, "a record /healthz doesn't confirm is unknown, so the limit line shows");
  // the confirm names this machine as its own Studio does ("Server2 · your computer" in its sidebar), not Core's "localhost".
  assert.equal((await world({ ...target(), workspace: "Server2" }).call("/requests")).body.here.name, "Server2");
  assert.equal(await bearerChecks("/orh", async () => ({ status: 200, body: { pid: 1 } }), async () => { throw new Error("ENOENT"); }), null);
});

test("a personal computer is linked only with 'I understand', checked here before Core; marked a server, no extra step; the person goes as Core's header", async () => {
  const ok = { status: 200, body: { ok: true, decision: "approve" } };
  const mac = world({ ...target(), platform: "darwin", post: async () => ok });
  for (const understood of [undefined, "true", 1, "yes", {}]) {
    const r = await mac.call("/decide", { method: "POST", body: { request: "654321", decision: "approve", ...(understood === undefined ? {} : { understood }) } });
    assert.deepEqual([r.status, r.body.reason], [400, "understand"], `understood ${JSON.stringify(understood)}`);
  }
  assert.equal(mac.posts.length, 0, "never reaches Core without the tick");
  assert.deepEqual((await mac.call("/decide", { method: "POST", body: { request: "654321", decision: "approve", understood: true } })).body, { ok: true, decision: "approve" });
  assert.deepEqual(mac.posts, [["/api/hosts/pair-decision", { request: "654321", decision: "approve", author: "maya@external" }]]);
  assert.equal((await mac.call("/decide", { method: "POST", body: { request: "654321", decision: "deny" } })).status, 200, "Not now needs no tick");
  const marked = world({ ...target(), platform: "darwin", post: async () => ok });
  assert.deepEqual((await marked.call("/server", { method: "POST", body: { server: true } })).body, { ok: true, server: true });
  assert.equal((await marked.call("/decide", { method: "POST", body: { request: "qitem-20261205070000-abcdef", decision: "approve" } })).status, 200, "a server or work machine: no extra step");
  assert.equal((await marked.call("/requests")).body.here.personal, false);
});

test("deciding: Core's refusals in plain words; a bad request or choice never reaches Core", async () => {
  for (const [answer, why] of [[{ status: 404, body: { error: "pair_request_unknown" } }, WORDS.goneRequest], [{ status: 409, body: { error: "pair_request_expired" } }, WORDS.goneRequest],
    [{ status: 409, body: { error: "pair_request_decided", decision: "deny" } }, WORDS.decided("declined")]]) {
    assert.equal((await world({ post: async () => answer }).call("/decide", { method: "POST", body: { request: "654321", decision: "approve" } })).body.why, why);
  }
  const w = world();
  for (const body of [{ request: "12345", decision: "approve" }, { request: "654321", decision: "maybe" }, { request: "654321; rm", decision: "deny" }]) assert.equal((await w.call("/decide", { method: "POST", body })).status, 400);
  assert.equal(w.posts.length, 0);
});

test("host.mjs lets only these /api/hosts writes through, in exactly their shapes", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const fns = new Function(`${src.slice(src.indexOf("const linkStart"), src.indexOf("const daemonPost"))}; return { linkStart, linkDecide, linkForget, linkAttempt, linkFeed };`)();
  // A linked machine's questions in Needs you: only turning one host's feed on, exactly { value: "true" }.
  assert.equal(fns.linkFeed("/api/config/feed.subscriptions.mac-mini.enabled", { value: "true" }), true);
  assert.equal(fns.linkFeed("/api/config/feed.subscriptions.mac-mini.enabled", { value: "false" }), true, "Forget turns it off");
  for (const [p, b] of [["/api/config/feed.subscriptions.mac-mini.enabled", { value: false }], ["/api/config/feed.subscriptions.mac-mini.enabled", { value: true }],
    ["/api/config/feed.subscriptions.mac-mini.enabled", { value: "true", x: 1 }], ["/api/config/feed.subscriptions.mac..x.enabled", { value: "true" }],
    ["/api/config/feed.subscriptions..enabled", { value: "true" }], ["/api/config/daemon.port", { value: "true" }], ["/api/config/feed.subscriptions.a/b.enabled", { value: "true" }],
    ["/api/config/feed.subscriptions.mac.enabled/x", { value: "true" }]]) assert.equal(fns.linkFeed(p, b), false, `${p} ${JSON.stringify(b)}`);
  // A machine this one can't reach: Core's attempt, exactly { id, requester }.
  assert.equal(fns.linkAttempt("/api/hosts/reverse-attempts", { id: "office-mini", requester: "Maya's Studio (maya.openrig.ai)" }), true);
  for (const b of [{ id: "local", requester: "x" }, { id: "office-mini" }, { id: "office-mini", requester: "x", hostId: "y" }, { id: "a b", requester: "x" }, { id: "m", requester: "a\nb" }, null])
    assert.equal(fns.linkAttempt("/api/hosts/reverse-attempts", b), false, JSON.stringify(b));
  assert.equal(fns.linkAttempt("/api/reverse-channel/attempt/x", { id: "m", requester: "x" }), false);
  // Forget's remove: exactly { id } of a host id, never local, nothing else on /api/hosts/remove.
  assert.equal(fns.linkForget("/api/hosts/remove", { id: "mac-mini" }), true);
  for (const b of [{ id: "local" }, { id: "../x" }, { id: "mac", force: true }, {}, null]) assert.equal(fns.linkForget("/api/hosts/remove", b), false, JSON.stringify(b));
  assert.equal(fns.linkForget("/api/hosts/update", { id: "mac-mini" }), false);
  const start = { url: "http://mac-mini:7433", id: "mac-mini", requester: "Maya's Studio (maya.openrig.ai)" };
  assert.equal(fns.linkStart("/api/hosts/pair", start), true);
  for (const [name, p, b] of [["add", "/api/hosts/add", start], ["remove", "/api/hosts/remove", { id: "x" }], ["an extra field", "/api/hosts/pair", { ...start, human: "x@external" }],
    ["local", "/api/hosts/pair", { ...start, id: "local" }], ["a path", "/api/hosts/pair", { ...start, url: "http://mac/x" }], ["control chars", "/api/hosts/pair", { ...start, requester: "a\nb" }]]) assert.equal(fns.linkStart(p, b), false, name);
  assert.equal(fns.linkDecide("/api/hosts/pair-decision", { request: "654321", decision: "approve", author: "maya@external" }), true);
  assert.equal(fns.linkDecide("/api/hosts/pair-decision", { request: "qitem-20261205070000-abcdef", decision: "deny" }), true);
  for (const b of [{ request: "654321", decision: "approve", force: true }, { request: "1", decision: "approve" }, { request: "654321", decision: "yes" }, { request: "654321", decision: "deny", author: "maya" }])
    assert.equal(fns.linkDecide("/api/hosts/pair-decision", b), false, JSON.stringify(b));
});

test("the confirm says only what's true today: the terminal line by this machine's real check; Tailscale's reach; the interim unlink; the personal block and tick", async () => {
  const { confirmLines, KWORDS } = await import("../web/places/agents/link.mjs");
  const P = "Maya's Studio (maya.openrig.ai)";
  const server = confirmLines({ personal: false, terminalSeparate: false }, P);
  assert.equal(server.intro, `Linking gives the machine running ${P} this machine's OpenRig operator key. With it, that machine's OpenRig, its agents and anyone using it can:`);
  assert.deepEqual(server.bullets, KWORDS.can);
  assert.deepEqual(KWORDS.can, ["see, start, stop and configure this machine's rigs and agents, including the command an agent runs;", "read their conversations and work;", "talk to them, act on their work and change OpenRig's settings here."], "the full operator grant, plainly");
  // No interim terminal or unlink lines; the tailnet line, then the guide's link.
  assert.deepEqual(server.lines, [`Everyone who can open ${P}, and anything running on its machine, gets this access.`,
    "Its agents work with this machine's sign-ins, such as Claude or Codex, so anyone with that access uses those accounts through them.",
    "Any device on your tailnet can already reach OpenRig here, linked or not."]);
  assert.equal(server.personal, null); assert.equal(server.tick, null);
  // With its own terminal token, Core refuses the linked Studio's Talk too (one check today): no "talk to them" promise.
  const own = confirmLines({ personal: false, terminalSeparate: true }, P);
  assert.deepEqual(own.bullets, [KWORDS.can[0], KWORDS.can[1], "act on their work and change OpenRig's settings here."]);
  assert.equal(own.lines[0], `While this machine has its own terminal token, ${P} can't talk to its agents or type into their terminal sessions, but it can still start them with a command it chooses.`);
  assert.ok(!own.bullets.some((b) => /talk to them/.test(b)));
  const mac = confirmLines({ personal: true, terminalSeparate: false }, P);
  assert.ok(!mac.lines.includes(KWORDS.tailnet), "on a personal computer the tailnet line sits in the yellow block instead");
  // one block, plain about full control and the tailnet; 'Tailscale's access rules' links to Tailscale's own page.
  assert.deepEqual(mac.personal, [`This looks like a personal computer. Linking gives everyone who can open ${P} full control of OpenRig on it, including choosing what its agents run, and any device on your tailnet can already reach it.`]);
  assert.equal(mac.tick, `I understand that everyone who can open ${P} gets full control of OpenRig on this computer.`, "one tick");
  assert.equal(confirmLines({ personal: true, terminalSeparate: true }, P).tick, mac.tick);
  assert.ok(!Object.values(confirmLines({ personal: true }, P)).flat().filter(Boolean).some((t) => /unlink/i.test(String(t))), "never a per-Studio unlink promise (Core has none)");
  assert.equal(/** @type {any} */ (KWORDS).unlink, undefined, "the old unlink line is gone");
  // a machine that isn't on a tailnet (the page says "Tailscale isn't set up on this machine") doesn't get the tailnet line.
  assert.ok(!confirmLines({ personal: false, onTailnet: false }, P).lines.includes(KWORDS.tailnet));
  assert.equal(confirmLines({ personal: true, onTailnet: false }, P).personal?.length, 1);
  assert.ok(confirmLines({ personal: false, onTailnet: true }, P).lines.includes(KWORDS.tailnet));
});

test("the waiting line names the code once, first", async () => {
  const { KWORDS } = await import("../web/places/agents/link.mjs");
  const w = KWORDS.waiting("mac-mini", "841173");
  assert.equal(w, "Code 841173. Waiting for mac-mini to accept. Open Studio on mac-mini and approve the link there, or run rig host approve 841173 on it.");
  assert.equal(w.match(/841173/g)?.length, 2, "the code, and the command that names it");
  assert.equal(KWORDS.waiting("mac-mini", ""), "Waiting for mac-mini to accept. Open Studio on mac-mini and approve the link there.");
});


test("the requester's name is its own claim, and the code leads with what to do if nobody here asked", async () => {
  const { KWORDS } = await import("../web/places/agents/link.mjs");
  assert.equal(KWORDS.title("Mac mini", "Maya's Studio (maya.openrig.ai)"), `Link Mac mini to a Studio that calls itself "Maya's Studio (maya.openrig.ai)"?`);
  assert.equal(KWORDS.codeFirst("654321"), "Approve only if your other Studio shows code 654321. If you didn't just ask from your other Studio, decline.");
  const page = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  const card = page.slice(page.indexOf("function confirmCard("));
  assert.ok(card.indexOf("data-code-first") < card.indexOf("KWORDS.title(me, primary)"), "the code line comes before the title");
});

test("the host id from a whole IP; the poll stops after a quiet minute", async () => {
  assert.equal(idOf("http://100.64.1.2:7433"), "100-64-1-2"); assert.equal(idOf("http://mac-mini.example.ts.net"), "mac-mini");
  const page = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  assert.match(page, /slow = !!quiet && Date\.now\(\) - quiet >= QUIET_MS;/);   // by the clock, then slower, never stopping before Core's request lapses
});

test("home stops checking after a minute of the other machine not answering, by the clock: an unanswered poll waits ~10 s for Core", async () => {
  const { quietSince, QUIET_MS } = await import("../web/places/agents/link.mjs");
  // Polls every 3 s, each unanswered one taking 10 s: asked at 0, 13, 26, 39, 52, 65 s.
  let since = 0, gaveUpAt = null;
  const T0 = 1_796_000_000_000;
  for (const asked of [0, 13_000, 26_000, 39_000, 52_000, 65_000, 78_000].map((x) => T0 + x)) {
    since = quietSince(since, asked, true);
    const answeredAt = asked + 10_000;
    if (since && answeredAt - since >= QUIET_MS) { gaveUpAt = answeredAt; break; }
  }
  assert.equal(gaveUpAt, T0 + 62_000, "about a minute after the first unanswered poll was asked, not 20 polls (over 4 minutes)");
  assert.equal(quietSince(13_000, 26_000, false), 0, "an answer resets the clock");
  assert.equal(quietSince(0, 26_000, true), 26_000, "the clock starts when the first unanswered poll was asked");
});


test("anyone admitted links: a collaborator (or one with no person here) starts, approves, declines and marks 'server', and who did it is recorded", async () => {
  const collaborator = { actorEntityId: "sam", admittedEmail: "sam@example.com" }, visitor = { admittedEmail: "rita@example.com" };
  for (const [v, who] of [[collaborator, "sam@external"], [visitor, "rita@example.com"]]) {
    const w = world({ ...target(), platform: "linux", post: async (p) => (p === "/api/hosts/pair" ? { status: 200, body: { pairId: PAIR, code: "123456" } } : { status: 200, body: { ok: true } }), viewer: v });
    const start = await w.call("/start", { method: "POST", body: { url: "mac:7433" } });
    assert.equal(start.status, 200, JSON.stringify(start.body)); assert.equal(start.body.ok, true);
    for (const decision of ["approve", "deny"]) {
      const d = await w.call("/decide", { method: "POST", body: { request: "654321", decision } });
      assert.deepEqual([d.status, d.body], [200, { ok: true, decision }], decision);
    }
    const sv = await w.call("/server", { method: "POST", body: { server: true } });
    assert.deepEqual([sv.status, sv.body], [200, { ok: true, server: true }]);
    assert.deepEqual(w.posts.map(([p]) => p), ["/api/hosts/pair", "/api/hosts/pair-decision", "/api/hosts/pair-decision"], "each write reached Core");
    // Core takes the decision's person as x-openrig-session (author) when there's one; the host log names who acted either way.
    assert.equal(w.posts[1][1].author, v.actorEntityId ? "sam@external" : undefined);
    assert.equal(JSON.parse(Object.values(w.written)[0]).by, who, "the server mark records who set it");
    assert.ok(w.logged.length === 4 && w.logged.every((l) => l.endsWith(`, by ${who}`)), w.logged.join("\n"));
    assert.equal("owner" in (await w.call("/requests")).body.here, false, "no owner flag for the page to gate on");
  }
});

test("link.mjs never reads the viewer's machine-owner flag, and the page offers Link to everyone admitted", () => {
  const src = fs.readFileSync(new URL("../server/places/link.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /machineOwner|not_owner/);
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(page, /canLink|data-not-owner/);
});

test("after a quiet minute home keeps checking, slower, until the request lapses: Core finishes a link only when home checks again", async () => {
  const { KWORDS } = await import("../web/places/agents/link.mjs");
  const page = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(page, /return say\(KWORDS\.gaveUp/, "the quiet minute no longer ends the poll");
  assert.match(page, /setTimeout\(res, slow \? SLOW_MS : POLL_MS\)/);
  assert.match(KWORDS.gaveUp("mac"), /this page finishes the link when mac answers\. Keep this page open\.$/);
  assert.match(KWORDS.linked("Maya's Studio"), /^Approved\. Maya's Studio finishes the link the next time it checks/, "the machine says approved, not linked, until home collects");
});

test("the confirm links the lock-down guide as 'How to limit who reaches this machine', beside the tailnet line and in the personal block", async () => {
  const { KWORDS, LOCKDOWN_GUIDE } = await import("../web/places/agents/link.mjs");
  assert.equal(LOCKDOWN_GUIDE, "https://openrig.ai/help/tailscale/"); assert.equal(KWORDS.guide, "How to limit who reaches this machine");
  const page = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  assert.equal(page.match(/data-lockdown>\$\{KWORDS\.guide\}/g)?.length, 1, "beside the tailnet line");
  assert.equal(page.match(/href=\$\{LOCKDOWN_GUIDE\} target="_blank" rel="noopener" data-lockdown>\$\{KWORDS\.rules\}/g)?.length, 1, "the personal block's 'Tailscale's access rules' goes to the guide too");
});

// Forget: HOME removes a linked machine with Core's own /api/hosts/remove, then deletes
// the key file pairing wrote, exactly secrets/host-<id>.token under this OpenRig home; a key placed elsewhere is the person's and stays.
const HOSTS = (entries) => async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts: entries } } : { status: 404, body: null });
test("Forget: Core's remove with exactly { id }, then the pairing's own key file; a key file placed elsewhere stays", async () => {
  const w = world({ get: HOSTS([{ id: "mac-mini", transport: "http", url: "http://mac-mini:7433", bearer_file: "/orh/secrets/host-mac-mini.token" }]), post: async () => ({ status: 200, body: { ok: true } }) });
  assert.deepEqual(await w.call("/forget", { method: "POST", body: { id: "mac-mini" } }), { status: 200, body: { ok: true, id: "mac-mini", keyRemoved: true, questionsOff: true } });
  // Then its questions stop being read: Core's remove leaves the feed subscription on.
  assert.deepEqual(w.posts, [["/api/hosts/remove", { id: "mac-mini" }], ["/api/config/feed.subscriptions.mac-mini.enabled", { value: "false" }]]);
  assert.deepEqual(w.removed, ["/orh/secrets/host-mac-mini.token"]);
  const hand = world({ get: HOSTS([{ id: "lab", transport: "http", url: "http://lab:7433", bearer_file: "/home/maya/keys/lab.token" }]), post: async () => ({ status: 200, body: { ok: true } }) });
  assert.deepEqual(await hand.call("/forget", { method: "POST", body: { id: "lab" } }), { status: 200, body: { ok: true, id: "lab", keyRemoved: null, questionsOff: true } });
  assert.deepEqual(hand.removed, [], "a key the person placed by hand isn't touched");
  const gone = world({ get: HOSTS([{ id: "mac-mini", bearer_file: "/orh/secrets/host-mac-mini.token" }]), post: async () => ({ status: 200, body: { ok: true } }), removeFile: async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } });
  assert.equal((await gone.call("/forget", { method: "POST", body: { id: "mac-mini" } })).body.keyRemoved, true, "already gone counts as removed");
  const stuck = world({ get: HOSTS([{ id: "mac-mini", bearer_file: "/orh/secrets/host-mac-mini.token" }]), post: async () => ({ status: 200, body: { ok: true } }), removeFile: async () => { throw Object.assign(new Error("x"), { code: "EACCES" }); } });
  assert.deepEqual((await stuck.call("/forget", { method: "POST", body: { id: "mac-mini" } })).body, { ok: true, id: "mac-mini", keyRemoved: false, why: WORDS.keyLeft("/orh/secrets/host-mac-mini.token"), questionsOff: true });
  // Someone other than the owner forgets a dead machine: it goes, and who did it is recorded.
  const theo = world({ get: HOSTS([{ id: "mac-mini", bearer_file: "/orh/secrets/host-mac-mini.token" }]), post: async () => ({ status: 200, body: { ok: true } }), viewer: { admittedEmail: "theo@example.com" } });
  assert.deepEqual((await theo.call("/forget", { method: "POST", body: { id: "mac-mini" } })).body, { ok: true, id: "mac-mini", keyRemoved: true, questionsOff: true });
  assert.deepEqual(theo.posts[0], ["/api/hosts/remove", { id: "mac-mini" }]); assert.deepEqual(theo.logged, ["studio-ui link: forgot mac-mini, by theo@example.com"]);
  // A subscription Core won't turn off doesn't undo the Forget: it's done, and the log says the subscription is left.
  const half = world({ get: HOSTS([{ id: "mac-mini", bearer_file: "/orh/secrets/host-mac-mini.token" }]), post: async (/** @type {string} */ p) => (p === "/api/hosts/remove" ? { status: 200, body: { ok: true } } : { status: 503, body: null }) });
  assert.equal((await half.call("/forget", { method: "POST", body: { id: "mac-mini" } })).body.ok, true);
  assert.ok(half.logged.includes("studio-ui link: mac-mini's questions are still subscribed after Forget (Core answered 503)"), half.logged.join("|"));
});

test("Forget refuses before Core: writes off, a bad id, a machine that isn't linked; Core's own refusals in plain words", async () => {
  const entries = [{ id: "mac-mini", bearer_file: "/orh/secrets/host-mac-mini.token" }];
  for (const [name, w, why] of [["writes off", world({ get: HOSTS(entries), writes: false }), WORDS.noWrites],
    ["local", world({ get: HOSTS(entries) }), WORDS.badChoice], ["not linked", world({ get: HOSTS([]) }), WORDS.notLinked]]) {
    const r = await w.call("/forget", { method: "POST", body: { id: name === "local" ? "local" : "mac-mini" } });
    assert.equal(r.body.ok, false, name); assert.equal(r.body.why, why, name);
    assert.deepEqual(w.posts, [], `${name}: nothing reached Core`); assert.deepEqual(w.removed, [], `${name}: no file touched`);
  }
  const busy = world({ get: HOSTS(entries), post: async () => ({ status: 500, body: { error: "boom" } }) });
  const r = await busy.call("/forget", { method: "POST", body: { id: "mac-mini" } });
  assert.equal(r.body.why, WORDS.notNow); assert.deepEqual(busy.removed, [], "Core didn't remove it, so its key stays");
});

test("Forget on the page: offered to everyone admitted; the confirm says its line, Keep it first and the red verb last; a forget says so", async () => {
  const draw = async (_unused, answer = { ok: true, id: "mac-mini", keyRemoved: true }) => {
    const slot = fakeEl({ dataset: {} }), calls = []; let done = 0;
    const ctx = { api: async (p, o) => { calls.push([p, o?.body]); return answer; } };
    const h = await forgetSlot(/** @type {any} */ (slot), "mac-mini", "Mac mini", ctx, new AbortController().signal, () => { done++; });
    return { slot, calls, h, done: () => done };
  };
  const o = await draw(true);
  assert.deepEqual(o.calls, [], "nothing read to decide who may forget");
  assert.match(o.slot.innerHTML, /data-forget[^>]*>Forget this machine</);
  const confirm = toHtml(forgetTpl({ name: "Mac mini", ask: true }));
  assert.match(confirm, /Forget Mac mini\?/);
  assert.match(confirm, /Forget removes Mac mini from this Studio\. It doesn't block access to the machine\. To control which devices can reach it, use <a class="or-link" href="https:\/\/openrig\.ai\/help\/tailscale\/"[^>]*>Tailscale's access rules<\/a>\./);
  assert.ok(confirm.indexOf(">Keep it<") > 0 && confirm.indexOf(">Keep it<") < confirm.indexOf(">Forget Mac mini<"), "Keep it first, the red verb last");
  // A machine linked without Tailscale: Forget deletes its key, so it can't connect until linked again; no Tailscale line.
  const dial = toHtml(forgetTpl({ name: "office-box", ask: true, dial: true }));
  assert.match(dial, /Forget office-box\?/);
  assert.match(dial, /data-forget-dial>Forget removes office-box from this Studio and deletes its key here, so office-box can't connect again until you link it again\.</);
  assert.doesNotMatch(dial, /Tailscale/);
  assert.match(confirm, /class="or-btn small danger"[^>]*data-forget-go/);
  await o.h.go();
  assert.deepEqual(o.calls.at(-1), ["/api/places/link/forget", { id: "mac-mini" }]);
  assert.match(o.slot.innerHTML, /Mac mini is no longer in this Studio\./); assert.equal(o.done(), 1);
  const left = await draw(true, { ok: true, id: "mac-mini", keyRemoved: false, why: WORDS.keyLeft("/orh/secrets/host-mac-mini.token") });
  await left.h.go();
  assert.match(left.slot.innerHTML, /class="warn"[^>]*>It's no longer in this Studio, but its saved key couldn't be deleted/);
  const failed = await draw(true, { ok: false, why: WORDS.notNow });
  await failed.h.go();
  assert.match(failed.slot.innerHTML, /couldn't start the link just now|Try again in a minute/); assert.equal(failed.done(), 0);
});

test("Forget and an approved link drop the machines place's kept list, so Locations shows the change at once", async () => {
  const drops = [];
  const machines = { drop: (id) => drops.push(["forgot", id ?? null]), linked: (id) => drops.push(["linked", id ?? null]) };
  const hosts = { hosts: [{ id: "mac", transport: "http", url: "http://mac:7433", bearer_file: "/orh/secrets/host-mac.token" }] };
  const handle = createLink({ machines, removeFile: async () => {} });
  const daemon = { get: async (p) => (p === "/api/hosts" ? { status: 200, body: hosts } : p.startsWith("/api/hosts/pair/") ? { status: 200, body: { status: "approved", entry: { id: "mac" } } } : { status: 404 }),
    post: async () => ({ status: 200, body: { ok: true } }) };
  const cfg = { writes: true, openrigHome: "/orh", workspace: "Maya" }, viewer = { actorEntityId: "maya" };
  const f = await handle.forget(daemon, { id: "mac" }, viewer, cfg);
  assert.equal(f.status, 200); assert.deepEqual(drops, [["forgot", "mac"]], "Forget drops the list and that machine's kept agents");
  await handle.status(daemon, "3f2b1c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f");
  assert.deepEqual(drops, [["forgot", "mac"], ["linked", "mac"]], "an approved link reads the list again, as a join, never as a Forget");
  const { createMachines } = await import("../server/places/machines.mjs");
  let reads = 0; const m = createMachines(); const d = async () => { reads++; return { status: 200, body: { hosts: [] } }; };
  await m.machines(d); await m.machines(d); assert.equal(reads, 1, "the list is kept"); m.drop("mac"); await m.machines(d); assert.equal(reads, 2, "drop() makes the next read ask Core");
});

// The Tailscale list's Link built :7433, so a Hosted peer (Core on 7470) could never be linked from it, and
// a typed name with no port went to port 80. An address with no port is tried on Core's two defaults, and linked where OpenRig answers.
test("an address with no port is linked on the Core default that answers (7433, then 7470); a given port is kept; none answers: 7433", async () => {
  assert.deepEqual(CORE_PORTS, [7433, 7470]);
  const tried = [];
  const only7470 = async (u) => { tried.push(u); if (u.includes(":7470/")) return { ok: true, json: async () => ({ status: "ok" }) }; throw new Error("refused"); };
  assert.equal(await withCorePort("http://box.example.ts.net", false, only7470), "http://box.example.ts.net:7470");
  assert.deepEqual(tried, ["http://box.example.ts.net:7433/healthz", "http://box.example.ts.net:7470/healthz"]);
  assert.equal(await withCorePort("http://100.1.2.3:43196", true, only7470), "http://100.1.2.3:43196", "a port the person gave is never changed");
  assert.equal(await withCorePort("http://gone", false, async () => { throw new Error("x"); }), "http://gone", "nothing answers: as given");
  assert.equal(await withCorePort("http://web", false, async () => ({ ok: true, json: async () => ({ hello: 1 }) })), "http://web", "something else answering isn't OpenRig");
  // Core behind an https proxy answers on the scheme's own port; it's the third candidate, and an explicit :443 counts as given.
  const proxied = async (u) => (u === "https://core.example.com/healthz" ? { ok: true, json: async () => ({ status: "ok" }) } : Promise.reject(new Error("no")));
  assert.equal(await withCorePort("https://core.example.com", false, proxied), "https://core.example.com");
  for (const raw of ["https://core.example.com:443", "http://mac:80", "mac-mini:7433", "100.1.2.3:43196", "[fd7a::1]:7433"]) assert.equal(hasPort(raw), true, raw);
  for (const raw of ["https://core.example.com", "mac-mini", "http://mac-mini/", "[fd7a::1]"]) assert.equal(hasPort(raw), false, raw);
  // Through /start: Core is asked for the probed address.
  const w = world({ fetchImpl: only7470, post: async () => ({ status: 200, body: { pairId: PAIR, code: "123456" } }) });
  await w.call("/start", { method: "POST", body: { url: "box.example.ts.net" } });
  assert.equal(w.posts[0][1].url, "http://box.example.ts.net:7470");
  // The page's Tailscale list sends no port, so the server's probe decides.
  const src = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.match(src, /linkMachine\(out, `http:\/\/\$\{p\.dnsName\}`, ctx/);
});

// A proxy in front of a Studio may replace /start's 502 with its own error page, so "couldn't be reached" never reached the person.
test("an unreachable machine answers 409 with the words, never a 502 the front door would swallow", async () => {
  const w = world({ post: async () => ({ status: 502, body: { error: "pair_target_unreachable", message: "x" } }) });
  const r = await w.call("/start", { method: "POST", body: { url: "http://mac-mini:7433" } });
  assert.deepEqual(r, { status: 409, body: { ok: false, why: WORDS.unreachable("mac-mini"), reason: "unreachable" } });
});

// A machine this one can't reach: home makes a link attempt through Core, shows the one command, and follows the
// attempt; the machine runs it, dials home, and its person approves there. Core's newer Forget deletes the key itself and says so.
const ATT = "AbCdEfGhIjKlMnOpQrStUv";
test("a machine this one can't reach: anyone admitted makes the attempt, exactly { id, requester }; the command comes back; no dial address means not offered", async () => {
  const w = world({ post: async () => ({ status: 200, body: { attempt: ATT, hostId: "office-mini", expiresAt: "2026-12-05T15:10:00Z", command: `rig host dial-home https://maya-r.example.test --attempt ${ATT}` } }) });
  const r = await w.call("attempt", { method: "POST", body: { id: "office-mini" } });
  assert.deepEqual(r, { status: 200, body: { ok: true, attempt: ATT, command: `rig host dial-home https://maya-r.example.test --attempt ${ATT}`, id: "office-mini", expiresAt: "2026-12-05T15:10:00Z" } });
  assert.deepEqual(w.posts, [["/api/hosts/reverse-attempts", { id: "office-mini", requester: "Maya's Studio (maya.openrig.ai)" }]]);
  // Core without a dial address for this home: the way isn't offered, in words.
  const none = world({ post: async () => ({ status: 200, body: { attempt: ATT, hostId: "office-mini", expiresAt: "x" } }) });
  assert.deepEqual((await none.call("attempt", { method: "POST", body: { id: "office-mini" } })).body, { ok: false, why: WORDS.noDialUrl, reason: "no_dial_url" });
  // A name another machine holds, a bad name, no writes; someone with no person here goes through.
  const taken = world({ post: async () => ({ status: 400, body: { error: "bad_attempt", message: "'vps' is already another machine's id here; choose another" } }) });
  assert.equal((await taken.call("attempt", { method: "POST", body: { id: "vps" } })).body.why, WORDS.nameTaken);
  for (const id of ["", "local", "!!!", "---"]) assert.equal((await w.call("attempt", { method: "POST", body: { id } })).body.why, WORDS.badName, id);
  const rita = world({ viewer: { admittedEmail: "rita@example.com" }, post: async () => ({ status: 200, body: { attempt: ATT, command: "rig host dial-home x", expiresAt: "x" } }) });
  assert.equal((await rita.call("attempt", { method: "POST", body: { id: "m" } })).status, 200); assert.deepEqual(rita.logged, ["studio-ui link: made a link attempt for m, by rita@example.com"]);
  assert.equal((await world({ writes: false }).call("attempt", { method: "POST", body: { id: "m" } })).body.why, WORDS.noWrites);
});

test("dial-in linking off (Core's default: no attempt route) says it's a setting and how to turn it on, never an old OpenRig; on, nothing changes", async () => {
  // Default: OPENRIG_REVERSE_CHANNEL unset, so Core has no route and answers 404, as current Core does.
  const off = await world({ post: async () => ({ status: 404, body: null }) }).call("attempt", { method: "POST", body: { id: "office-mini" } });
  assert.deepEqual(off, { status: 409, body: { ok: false, why: WORDS.dialOff, reason: "dial_off" } });
  assert.doesNotMatch(off.body.why, /too old|update|upgrade/i, "updating doesn't turn it on, so it never says to");
  assert.match(off.body.why, /OPENRIG_REVERSE_CHANNEL=1/); assert.match(off.body.why, /OPENRIG_REVERSE_DIAL_URL/); assert.match(off.body.why, /Tailscale/);
  // Configured (on, with a dial address): the attempt and its command, unchanged.
  const on = await world({ post: async () => ({ status: 200, body: { attempt: ATT, hostId: "office-mini", expiresAt: "x", command: `rig host dial-home https://home.example.test --attempt ${ATT}` } }) })
    .call("attempt", { method: "POST", body: { id: "office-mini" } });
  assert.equal(on.status, 200); assert.equal(on.body.command, `rig host dial-home https://home.example.test --attempt ${ATT}`);
  // On without an address: says the address is the missing piece.
  const noUrl = await world({ post: async () => ({ status: 200, body: { attempt: ATT, hostId: "office-mini", expiresAt: "x" } }) }).call("attempt", { method: "POST", body: { id: "office-mini" } });
  assert.equal(noUrl.body.reason, "no_dial_url"); assert.match(noUrl.body.why, /OPENRIG_REVERSE_DIAL_URL/); assert.doesNotMatch(noUrl.body.why, /too old/i);
  // An unknown failure stays unknown: neither "off" nor "too old".
  const err = await world({ post: async () => ({ status: 500, body: { error: "boom" } }) }).call("attempt", { method: "POST", body: { id: "office-mini" } });
  assert.equal(err.body.why, WORDS.notNow); assert.notEqual(err.body.reason, "dial_off");
});

test("following the attempt: the code once the machine asks, approved drops the machine list; an unknown or malformed attempt is said", async () => {
  const seq = [{ status: "waiting-for-machine", code: null }, { status: "pending", code: "654321" }, { status: "approved", code: "654321" }];
  // Core forgets a finished attempt's details after a while (a restart, say): then it answers 404.
  const w = world({ get: async (p) => (p === `/api/hosts/reverse-attempts/${ATT}` && seq.length ? { status: 200, body: seq.shift() } : { status: 404, body: null }) });
  assert.deepEqual((await w.call(`attempt/${ATT}`)).body, { ok: true, status: "waiting-for-machine" });
  assert.deepEqual((await w.call(`attempt/${ATT}`)).body, { ok: true, status: "pending", code: "654321" });
  assert.deepEqual((await w.call(`attempt/${ATT}`)).body, { ok: true, status: "approved", code: "654321" });
  assert.equal((await w.call(`attempt/${ATT}`)).body.why, WORDS.unknownAttempt);
  assert.equal((await w.call("attempt/not-an-attempt")).status, 404);
});

test("Forget with a Core that deletes the key itself: its answer is the one reported, and this place deletes nothing", async () => {
  const w = world({ get: async () => ({ status: 200, body: { hosts: [{ id: "office-mini", transport: "reverse", bearer_file: "/orh/secrets/host-office-mini.token" }] } }),
    post: async () => ({ status: 200, body: { ok: true, tokenFileRemoved: true } }) });
  assert.deepEqual((await w.call("forget", { method: "POST", body: { id: "office-mini" } })).body, { ok: true, id: "office-mini", keyRemoved: true, questionsOff: true });
  assert.deepEqual(w.removed, []);
});

// The grammar's one orange per view: Add a location's two ways to link are alternatives, so only the
// one this machine can complete is primary (orange): Link with Tailscale connected here, or on the Tailscale route (no Hosted machine in
// the network: the person puts their computers on Tailscale themselves), Make the command otherwise.
test("Add a location: one orange per view; the form this machine can complete is the primary", () => {
  const ac = new AbortController(), ctx = {};
  const btn = (t) => toHtml(t).match(/<button class="([^"]*)" type="submit">/)[1];
  assert.equal(btn(linkForm(ctx, ac.signal)), "btn pri sm", "primary by default (no caller changes meaning)");
  assert.equal(btn(linkForm(ctx, ac.signal, () => {}, false)), "btn ghost sm", "outlined, like the page's other secondary action");
  assert.equal(btn(dialForm(ctx, ac.signal, () => {}, false)), "btn ghost sm");
  assert.equal(btn(dialForm(ctx, ac.signal, () => {}, true)), "btn pri sm");
  const src = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.match(src, /linkForm\(ctx, signal, linked, true\)\}\$\{dialForm\(ctx, signal, linked, false\)\}/, "exactly one of the two is primary");
});

// A linked machine's questions reach Needs you by themselves. Core reads Needs you only
// from machines it subscribes to (feed.subscriptions.<id>.enabled), and nothing turned that on for a link, so its questions never showed.
test("an approved link (either way) turns on that machine's questions in Needs you; a failed turn-on is logged, never the link's failure", async () => {
  const posts = [], logged = [];
  const mk = (feed = 200) => ({ get: async (p) => (p.startsWith("/api/hosts/pair/") ? { status: 200, body: { status: "approved", entry: { id: "mac" } } }
      : p.startsWith("/api/hosts/reverse-attempts/") ? { status: 200, body: { status: "approved", hostId: "office" } } : { status: 404 }),
    post: async (p, b) => { posts.push([p, b]); return { status: p.startsWith("/api/config/") ? feed : 200, body: { ok: true } }; } });
  const handle = createLink({ machines: { drop: () => {} }, log: (l) => logged.push(l) });
  assert.deepEqual((await handle.status(mk(), "3f2b1c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f")).body, { ok: true, status: "approved" });
  assert.deepEqual((await handle.attemptStatus(mk(), "a".repeat(22))).body, { ok: true, status: "approved" });
  assert.deepEqual(posts, [["/api/config/feed.subscriptions.mac.enabled", { value: "true" }], ["/api/config/feed.subscriptions.office.enabled", { value: "true" }]]);
  posts.length = 0;
  assert.deepEqual((await handle.status(mk(500), "3f2b1c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f")).body, { ok: true, status: "approved" }, "still approved");
  assert.match(logged.join("\n"), /mac's questions aren't on in Needs you yet \(Core answered 500\)/);
});

test("Needs you's Show their questions here: only for a machine this Studio has linked, only with writes; Core's answer decides", async () => {
  const posts = [];
  const daemon = (feed = 200) => ({ get: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts: [{ id: "mac", transport: "http" }] } } : { status: 404 }),
    post: async (p, b) => { posts.push([p, b]); return { status: feed, body: {} }; } });
  const handle = createLink({ machines: { drop: () => {} }, log: () => {} });
  const cfg = { writes: true }, viewer = { actorEntityId: "maya" };
  assert.deepEqual(await handle.feed(daemon(), { machine: "mac" }, viewer, cfg), { status: 200, body: { ok: true } });
  assert.deepEqual(posts, [["/api/config/feed.subscriptions.mac.enabled", { value: "true" }]]);
  assert.equal((await handle.feed(daemon(), { machine: "srv" }, viewer, cfg)).status, 404, "not linked here: refused, nothing written");
  assert.equal((await handle.feed(daemon(), { machine: "../x" }, viewer, cfg)).status, 400);
  assert.equal((await handle.feed(daemon(), { machine: "local" }, viewer, cfg)).status, 400);
  assert.equal((await handle.feed(daemon(), { machine: "mac" }, viewer, { writes: false })).status, 403);
  assert.equal((await handle.feed(daemon(500), { machine: "mac" }, viewer, cfg)).status, 503);
  assert.equal(posts.length, 2, "only the two linked, allowed tries wrote");
});

// "My VPS" was refused in Link a machine without Tailscale, and the rule appeared only after the click. A name
// becomes the id itself: lower case, other characters one dash.
test("a machine's name becomes its link id: 'My VPS' -> my-vps; nothing usable left is the one refusal", async () => {
  const { idFromName } = await import("../server/places/link.mjs");
  for (const [n, id] of [["My VPS", "my-vps"], ["  Office Mac  ", "office-mac"], ["office-mini", "office-mini"], ["Maya's Mac (home)", "maya-s-mac-home"],
    ["build.box_2", "build.box_2"], ["--x--", "x"], ["Ünïcode box", "n-code-box"], ["a".repeat(80), "a".repeat(64)]]) assert.equal(idFromName(n), id, n);
  for (const n of ["", "   ", "!!!", "---", null]) assert.equal(idFromName(n), null, String(n));
  const w = world({ post: async () => ({ status: 200, body: { attempt: "a".repeat(22), command: "rig host dial-home https://x-r.example --attempt aaaa", expiresAt: "x" } }) });
  await w.call("attempt", { method: "POST", body: { id: "My VPS" } });
  assert.equal(w.posts[0][1].id, "my-vps", "the attempt is made under the id the name becomes");
  assert.equal((await world().call("attempt", { method: "POST", body: { id: "!!!" } })).body.reason, "bad_name");
});

test("a failed attempt says why, in Core's own words from the home; an approved one carries no reason", async () => {
  const why = "No person is registered on the target host, so nobody there can be asked to approve pairing.";
  const mk = (body) => ({ get: async () => ({ status: 200, body }), post: async () => ({ status: 200, body: {} }) });
  const calls = [];
  const h = createLink({ machines: { drop: (id) => calls.push(["forgot", id]), linked: (id) => calls.push(["linked", id]) }, log: () => {} });
  assert.deepEqual((await h.attemptStatus(mk({ status: "failed", why }), "a".repeat(22))).body, { ok: true, status: "failed", why });
  assert.deepEqual((await h.attemptStatus(mk({ status: "approved", hostId: "x", why: "ignored" }), "a".repeat(22))).body, { ok: true, status: "approved" });
  assert.deepEqual(calls, [["linked", "x"]], "an approved dial-home is a join, never a Forget");
  assert.equal((await h.attemptStatus(mk({ status: "failed", why: "w".repeat(900) }), "a".repeat(22))).body.why.length, 400, "bounded");
});

// Core's pairing.accept_network_tickets: Core's setting is the mark when Core has it; an explicit choice this Studio kept before
// moves into it once, only while Core's value is its default; an older Core keeps the file, as before.
const ACCEPT = "/api/config/pairing.accept_network_tickets";
const withAccept = (value, source, extra = {}) => target({ get: async (p) => p === ACCEPT ? { status: 200, body: { value, source } } : target().get(p), ...extra });

test("the mark is Core's pairing.accept_network_tickets when Core has it: a Mac at its default is personal; set on, it isn't; Linux's default is on", async () => {
  const off = world({ ...withAccept("false", "default"), platform: "darwin" });
  assert.equal((await off.call("/requests")).body.here.personal, true);
  assert.deepEqual(off.posts, [], "nothing to move: no earlier choice here");
  const on = world({ ...withAccept("true", "set"), platform: "darwin" });
  assert.deepEqual([(await on.call("/requests")).body.here.personal, (await on.call("/requests")).body.here.server], [false, true]);
  const ok = { status: 200, body: { ok: true, decision: "approve" } };
  const onDecide = world({ ...withAccept(true, "set"), platform: "darwin", post: async () => ok });
  assert.equal((await onDecide.call("/decide", { method: "POST", body: { request: "654321", decision: "approve" } })).status, 200, "Core's own value: no extra step");
  assert.equal((await world({ ...withAccept("true", "default"), platform: "linux" }).call("/requests")).body.here.server, true);
});

test("an earlier choice in link-machine.json moves into Core once, only while Core is at its default; an explicit Core value wins", async () => {
  const file = { "/data/link-machine.json": JSON.stringify({ server: true, at: "2026-12-10T00:00:00Z", by: "maya@external" }) };
  let core = { value: "false", source: "default" };
  const w = world({ platform: "darwin", files: file, get: async (p) => p === ACCEPT ? { status: 200, body: core } : target().get(p),
    post: async (p, b) => { if (p === ACCEPT) core = { value: b.value, source: "set" }; return { status: 200, body: {} }; } });
  assert.equal((await w.call("/requests")).body.here.personal, false, "the earlier choice holds");
  assert.deepEqual(w.posts, [[ACCEPT, { value: "true" }]]);
  const moved = JSON.parse(w.written["/data/link-machine.json"]);
  assert.equal(moved.server, true); assert.equal(moved.by, "maya@external"); assert.ok(moved.movedToCore, "the file records the move");
  await w.call("/requests"); assert.equal(w.posts.length, 1, "once");
  core = { value: "false", source: "default" };   // someone resets Core to its default later: the old choice doesn't come back
  assert.equal((await w.call("/requests")).body.here.personal, true); assert.equal(w.posts.length, 1);
  assert.ok(w.logged.some((l) => /moved this machine's earlier choice/.test(l)));
  const explicit = world({ ...withAccept("false", "set"), platform: "darwin", files: file });
  assert.equal((await explicit.call("/requests")).body.here.personal, true, "Core's explicit value wins over the file");
  assert.deepEqual(explicit.posts, []);
  const failing = world({ ...withAccept("false", "default"), platform: "darwin", files: file, post: async () => ({ status: 503, body: null }) });
  assert.equal((await failing.call("/requests")).body.here.personal, false, "a failed move still honours the choice");
  assert.equal(failing.written["/data/link-machine.json"], undefined, "and isn't recorded as moved, so it's tried again");
  assert.ok(failing.logged.some((l) => /didn't move into OpenRig yet \(Core answered 503\)/.test(l)));
});

test("marking a server writes Core's setting when Core has it (who set it stays in the file); a failed write says so; an older Core: the file", async () => {
  const w = world({ ...withAccept("false", "default"), platform: "darwin" });
  assert.deepEqual((await w.call("/server", { method: "POST", body: { server: true } })).body, { ok: true, server: true });
  assert.deepEqual(w.posts, [[ACCEPT, { value: "true" }]]);
  const f = JSON.parse(w.written["/data/link-machine.json"]); assert.equal(f.by, "maya@external"); assert.ok(f.movedToCore);
  await w.call("/server", { method: "POST", body: { server: false } }); assert.deepEqual(w.posts[1], [ACCEPT, { value: "false" }]);
  const bad = world({ ...withAccept("false", "default"), platform: "darwin", post: async () => ({ status: 500, body: { error: "x" } }) });
  const r = await bad.call("/server", { method: "POST", body: { server: true } });
  assert.deepEqual([r.status, r.body.why], [503, WORDS.notNow]); assert.deepEqual(bad.written, {}, "nothing recorded when Core didn't take it");
  const old = world({ ...target(), platform: "darwin" });
  assert.deepEqual((await old.call("/server", { method: "POST", body: { server: true } })).body, { ok: true, server: true });
  assert.deepEqual(old.posts, [], "an older Core: no config write"); assert.equal(JSON.parse(old.written["/data/link-machine.json"]).movedToCore, undefined);
});

test("a machine that takes the link from its network at once: linked now, its questions on, the list redrawn; already linked reads as linked", async () => {
  const dropped = [];
  const answer = (extra = {}) => ({ status: 200, body: { pairId: PAIR, code: "123456", target: "mac-mini", status: "approved", entry: { id: "mac-mini" }, network: { accepted: true, net: "n1", target: "mac-mini" }, ...extra } });
  const posts = [];
  const h = createLink({ machines: { drop: (id) => dropped.push(`forgot ${id}`), linked: (id) => dropped.push(id) }, log: () => {}, fetchImpl: async () => { throw new Error("no network"); } });
  const call = async (post) => { let out; await h({ method: "POST", headers: { host: "maya.openrig.ai" } }, null, { path: "/start", cfg: { writes: true, dataDir: "/data", workspace: "Maya" }, viewer: { actorEntityId: "maya" },
    daemon: { get: async () => ({ status: 404 }), post: async (p, b) => { posts.push([p, b]); return p === "/api/hosts/pair" ? post : { status: 200, body: {} }; } },
    readBody: async () => JSON.stringify({ url: "mac-mini:7433" }), json: (s, b) => { out = { status: s, body: b }; } }); return out; };
  assert.deepEqual(await call(answer()), { status: 200, body: { ok: true, pairId: PAIR, status: "approved", machine: "mac-mini", id: "mac-mini" } });
  assert.deepEqual(dropped, ["mac-mini"]);
  assert.deepEqual(posts[1], ["/api/config/feed.subscriptions.mac-mini.enabled", { value: "true" }]);
  assert.equal((await call(answer({ already: true }))).body.already, true);
});

test("when the machine didn't take it from the network, Core's own sentence is the why (bounded); without one, Studio's words", async () => {
  const say = "mac-mini doesn't accept links from this network yet. On mac-mini, turn it on in Studio, or approve the code there.";
  const r = await world({ post: async () => ({ status: 502, body: { error: "pair_human_required", network: { accepted: false, reason: "not_accepted_here", message: say } } }) }).call("/start", { method: "POST", body: { url: "mac-mini:7433" } });
  assert.deepEqual([r.status, r.body.why, r.body.reason], [409, say, "pair_human_required"]);
  const long = await world({ post: async () => ({ status: 502, body: { error: "pair_human_required", network: { accepted: false, reason: "x", message: "a".repeat(900) } } }) }).call("/start", { method: "POST", body: { url: "mac-mini:7433" } });
  assert.equal(long.body.why.length, 400);
  const none = await world({ post: async () => ({ status: 502, body: { error: "pair_human_required", network: { accepted: false, reason: "check_failed" } } }) }).call("/start", { method: "POST", body: { url: "mac-mini:7433" } });
  assert.equal(none.body.why, WORDS.noPerson("mac-mini"));
});

test("host.mjs lets through only Core's pairing.accept_network_tickets, exactly { value: 'true' | 'false' }", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const { linkAccept } = new Function(`${src.slice(src.indexOf("const linkStart"), src.indexOf("const daemonPost"))}; return { linkAccept };`)();
  assert.equal(linkAccept(ACCEPT, { value: "true" }), true); assert.equal(linkAccept(ACCEPT, { value: "false" }), true);
  for (const [p, b] of [[ACCEPT, { value: true }], [ACCEPT, { value: "yes" }], [ACCEPT, { value: "true", x: 1 }], [ACCEPT, null], ["/api/config/pairing.other", { value: "true" }], [`${ACCEPT}/x`, { value: "true" }]])
    assert.equal(linkAccept(p, b), false, `${p} ${JSON.stringify(b)}`);
  assert.match(src, /!linkAccept\(p, body\)/, "and daemonPost uses it");
});

test("the page: a machine that took the link at once says it's linked, redraws the list and never polls for a code", async () => {
  const slot = fakeEl({ dataset: {} }), calls = []; const done = [];
  slot._$litPart$ = { _$AI: (v) => { slot.innerHTML = toHtml(v); } };   // say() renders straight into the slot
  const ctx = { api: async (p) => { calls.push(p); return p === "/api/places/link/start" ? { ok: true, pairId: PAIR, status: "approved", machine: "mac-mini", id: "mac-mini" } : { ok: false }; } };
  await linkMachine(/** @type {any} */ (slot), "mac-mini:7433", ctx, new AbortController().signal, (id) => done.push(id));
  assert.deepEqual(calls, ["/api/places/link/start"]);
  assert.deepEqual(done, ["mac-mini"]);
  assert.match(slot.innerHTML, /mac-mini is linked\. Its agents show in Locations\./);
});

test("no move with writes off; after the move an unreadable Core isn't 'marked'; a mark Core can't take says so", async () => {
  const before = { "/data/link-machine.json": JSON.stringify({ server: true, at: "2026-12-10T00:00:00Z", by: "maya@external" }) };
  const ro = world({ ...withAccept("false", "default"), platform: "darwin", files: before, writes: false });
  assert.equal((await ro.call("/requests")).body.here.personal, false, "N1: the earlier choice still holds");
  assert.deepEqual(ro.posts, [], "N1: a Studio that makes no changes never writes Core");
  const moved = { "/data/link-machine.json": JSON.stringify({ server: true, at: "2026-12-10T00:00:00Z", by: "maya@external", movedToCore: "2026-12-16T19:00:00Z" }) };
  const down = (extra) => world({ ...target({ get: async (p) => (p === ACCEPT ? { status: 503, body: null } : target().get(p)) }), platform: "darwin", files: moved, ...extra });
  assert.equal((await down().call("/requests")).body.here.personal, true, "N2: Core unreadable after the move: not marked");
  const d = down({ post: async () => ({ status: 200, body: { ok: true, decision: "approve" } }) });
  assert.equal((await d.call("/decide", { method: "POST", body: { request: "654321", decision: "approve" } })).body.reason, "understand", "N2: the tick stays");
  const s = down();
  const r = await s.call("/server", { method: "POST", body: { server: true } });
  assert.deepEqual([r.status, r.body.why], [503, WORDS.notNow], "N3"); assert.deepEqual(s.written, {}, "N3: no file-only write");
  const old = world({ ...target(), platform: "darwin", files: before });
  assert.equal((await old.call("/requests")).body.here.personal, false, "an older Core, never moved: the file, as before");
});

test("Linux's switch: on by default it says so with Ask me first; off, Stop asking; each writes the mark; only with Core's setting", async () => {
  assert.equal((await world({ ...withAccept("true", "default"), platform: "linux" }).call("/requests")).body.here.network, true);
  assert.equal("network" in (await world({ ...target(), platform: "linux" }).call("/requests")).body.here, false, "an older Core: no switch to offer");
  const on = toHtml(acceptLine({ server: true }, {}, new AbortController().signal));
  assert.match(on, /This computer accepts links from your network without asking you\. <a[^>]*>Ask me first<\/a>/);
  const off = toHtml(acceptLine({ server: false }, {}, new AbortController().signal));
  assert.match(off, /This computer asks you to approve each link from your network\. <a[^>]*>Stop asking<\/a>/);
  const draw = async (here, requests = []) => {
    const el = fakeEl({ dataset: {} }); el._$litPart$ = { _$AI: (v) => { el.innerHTML = toHtml(v); } };
    const ctx = { api: async (p) => (p === "/api/places/link/requests" ? { ok: true, requests, here } : null) };
    await incomingLinks(/** @type {any} */ (el), ctx, new AbortController().signal); return el.innerHTML;
  };
  assert.match(await draw({ desktop: false, server: true, network: true }), /data-accept-links="on"/, "shown with no request open");
  assert.doesNotMatch(await draw({ desktop: false, server: true }), /data-accept-links/, "an older Core: none");
  assert.doesNotMatch(await draw({ desktop: true, server: true, network: true }), /data-accept-links/, "a Mac or PC: its mark is on the card");
});

test("the Mac/PC marked line says it accepts links from the network without asking", async () => {
  const { KWORDS } = await import("../web/places/agents/link.mjs");
  assert.equal(KWORDS.markedServer, "Marked as a server or work machine, so it accepts links from your network without asking you.");
});

test("a link attempt survives a reload: kept in this tab's store (never the address), followed again until it ends or expires", async () => {
  const kv = new Map(); const store = { get: (k, d) => (kv.has(k) ? kv.get(k) : d), set: (k, v) => kv.set(k, v) };
  const exp = new Date(Date.now() + 9 * 60_000).toISOString();
  const calls = [];
  let status = "waiting-for-machine";
  const ctx = { store, api: async (p, o) => { calls.push([p, o?.method ?? "GET"]);
    if (p === "/api/places/link/attempt") return { ok: true, attempt: "A".repeat(22), command: "rig host dial-home https://h-r.example --attempt " + "A".repeat(22), id: "preview-vps", expiresAt: exp };
    return { ok: true, status }; } };
  const slot = fakeEl({ dataset: {} }); slot._$litPart$ = { _$AI: (v) => { slot.innerHTML = toHtml(v); } };
  const ac = new AbortController();
  const run = dialMachine(/** @type {any} */ (slot), "preview-vps", ctx, ac.signal);
  let k;
  try {
    await new Promise((r) => setTimeout(r, 20));
    k = store.get("dialAttempt", null);
    assert.deepEqual([k?.id, k?.attempt, k?.expiresAt], ["preview-vps", "A".repeat(22), exp], "kept in the tab's store");
  } finally { ac.abort(); await run.catch(() => {}); }   // the follow loop ends even when an assertion fails
  // The reload: a fresh page with the same store follows the same attempt, without making another.
  calls.length = 0;
  const slot2 = fakeEl({ dataset: {} }); slot2._$litPart$ = { _$AI: (v) => { slot2.innerHTML = toHtml(v); } };
  status = "approved";
  const done = [];
  await dialMachine(/** @type {any} */ (slot2), k.id, ctx, new AbortController().signal, (id) => done.push(id), k);
  assert.equal(calls.some(([p, m]) => p === "/api/places/link/attempt" && m === "POST"), false, "no second attempt");
  assert.ok(calls.some(([p]) => p === `/api/places/link/attempt/${"A".repeat(22)}`), "the same attempt is followed");
  assert.deepEqual(done, ["preview-vps"]);
  assert.equal(store.get("dialAttempt", "gone"), null, "forgotten once it ends");
  store.set("dialAttempt", { ...k, expiresAt: new Date(Date.now() - 1000).toISOString() });
  const { dialForm: form } = await import("../web/places/agents/link.mjs");
  calls.length = 0; toHtml(form(ctx, new AbortController().signal)); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [], "an expired kept attempt isn't followed");
});

test("a failed switch click says why; a Studio that makes no changes offers no switch or mark", async () => {
  const el = fakeEl({ dataset: {} }); el._$litPart$ = { _$AI: (v) => { el.innerHTML = toHtml(v); } };
  const draw = async (here) => { const ctx = { api: async (p) => (p === "/api/places/link/requests" ? { ok: true, requests: [], here } : null) };
    await incomingLinks(/** @type {any} */ (el), ctx, new AbortController().signal); return el.innerHTML; };
  assert.doesNotMatch(await draw({ desktop: false, server: true, network: true, writes: false }), /data-accept-links/);
  assert.match(await draw({ desktop: false, server: true, network: true, writes: true }), /data-accept-links="on"/);
  assert.match(await draw({ desktop: false, server: true, network: true }), /data-accept-links="on"/, "an older host without the field: as before");
  assert.equal((await world({ writes: false, ...target() }).call("/requests")).body.here.writes, false);
  const src = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(a && a\.ok !== false\) redraw\(\); else if \(out\) render\(html` <span class="warn" role="status">\$\{why\(a, KWORDS\.lost\)\}<\/span>`, out\);/, "the switch says why");
  assert.equal((src.match(/else markSaid\(e, a\);/g) ?? []).length, 2, "both mark clicks say why");
});

test("Forget: Core takes the machine's questions with its entry and says so; this place turns them off only for a Core that doesn't say", async () => {
  const entry = [{ id: "mac-mini", transport: "http", url: "http://mac-mini:7433" }];
  for (const [said, configStatus, want, posts] of [[true, 200, true, 1], [false, 200, false, 1], [undefined, 200, true, 2], [undefined, 500, false, 2]]) {
    const sent = [];
    const w = world({ get: HOSTS(entry), post: async (p, b) => { sent.push(p);
      return p === "/api/hosts/remove" ? { status: 200, body: { ok: true, tokenFileRemoved: true, ...(said === undefined ? {} : { feedSubscriptionRemoved: said }) } } : { status: configStatus, body: {} }; } });
    const r = await w.call("/forget", { method: "POST", body: { id: "mac-mini" } });
    assert.equal(r.body.questionsOff, want, `Core said ${said}, its config answered ${configStatus}`);
    assert.equal(sent.length, posts, said === undefined ? "a Core that doesn't say: turned off here, for the id just removed" : "Core said: nothing more is sent");
  }
});

test("a machine linked through the approval path is uncertain until the registry is read again, never forgotten", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z");
  const m = createMachines({ now: () => t });
  const hosts = [{ id: "old", transport: "http", url: "http://old:7433", status: "reachable" }];
  const reg = async () => ({ status: 200, body: { hosts: [...hosts] } });
  await m.machinesOf(reg);                                  // the registry before the link
  m.noteAnswered(["fresh"]);                                // an old machine once answered under this id
  const handle = createLink({ machines: m, removeFile: async () => {} });
  const daemon = { get: async (/** @type {string} */ p) => (p.startsWith("/api/hosts/pair/") ? { status: 200, body: { status: "approved", entry: { id: "fresh" } } } : { status: 404 }),
    post: async () => ({ status: 200, body: { ok: true } }) };
  t += 1000;
  await handle.status(daemon, "3f2b1c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f");   // approved: the new machine's id comes back
  hosts.push({ id: "fresh", transport: "reverse", status: "unreachable", link: { state: "never-connected" } });
  // The aggregate names it before the list is read again: its failed read must count (uncertain), not vanish as a Forget would.
  assert.equal(m.registered(reg, ["old", "fresh"])?.has("fresh") ?? true, true);
  await m.machinesOf(reg); t += 60_000;
  assert.equal(m.registered(reg, ["old", "fresh"])?.has("fresh"), true, "listed once read");
  // The id's last answer went with the approval: the new machine has never connected, never "the old one, last heard then".
  assert.deepEqual(m.notConnected(reg).get("fresh"), { since: null });
});

test("behind a door, a link decision from someone with no person here is refused: Core would record it as this computer's person", async () => {
  const ok = { status: 200, body: { ok: true, decision: "approve" } };
  for (const viewer of [{ actorEntityId: null, actorSession: null, actorLocal: false, admittedEmail: "visitor@example.com" }, { actorEntityId: null, actorSession: null, actorLocal: false }]) {
    const w = world({ ...target(), post: async () => ok, viewer });
    for (const decision of ["approve", "deny"]) {
      const r = await w.call("/decide", { method: "POST", body: { request: "654321", decision } });
      assert.deepEqual([r.status, r.body.reason], [403, "no_person"], JSON.stringify(viewer));
      assert.match(r.body.why, /hasn't linked your sign-in to a person yet, so nothing was decided/);
    }
    assert.equal(w.posts.length, 0, "nothing reached Core");
  }
  // A person this machine knows still decides, as their person; the local route is unchanged.
  const known = world({ ...target(), post: async () => ok, viewer: { actorEntityId: "sam", actorLocal: false } });
  assert.equal((await known.call("/decide", { method: "POST", body: { request: "654321", decision: "approve" } })).status, 200);
  assert.deepEqual(known.posts.at(-1), ["/api/hosts/pair-decision", { request: "654321", decision: "approve", author: "sam@external" }]);
});

test("a link card keeps its buttons after a refusal that isn't 409, so a no_person answer's 'Try again in a moment' can be done", () => {
  const card = fs.readFileSync(new URL("../web/places/agents/link.mjs", import.meta.url), "utf8");
  assert.ok(card.includes("if (a?.status !== 409) { buttons(card, false); syncTick(card); }"), "only a gone request (409) leaves the buttons off");
  const place = fs.readFileSync(new URL("../server/places/link.mjs", import.meta.url), "utf8");
  assert.match(place, /if \(viewer\?\.actorLocal === false && !author\) return \{ status: 403, /, "no_person is answered with a status the card retries from");
});
